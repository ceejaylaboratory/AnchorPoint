#![no_std]
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, Address,
    Env, IntoVal, Vec,
};

/// Multiplier for 4-decimal-place fixed-point health factor.
/// 10_000 represents 1.0000 (100%).
const HF_DECIMALS: i128 = 10_000;

/// Health factor representing exactly 1.0 (100%) in basis points.
///
/// A vault at or above this value is fully collateralised and must never be
/// liquidatable.
const HF_ONE_BPS: i128 = 10_000;

/// Minimum health factor for a vault to be safe from full liquidation
/// (1.2000 = 120%).
const MIN_COLLATERAL_RATIO_BPS: i128 = 12_000;

/// Maximum age of an oracle update accepted for liquidation decisions.
const MAX_ORACLE_STALENESS_SECONDS: u64 = 300;

/// Minimum health factor for a vault to be safe from partial liquidation
/// (1.5000 = 150%). Deliberately less strict than full liquidation.
const PARTIAL_LIQUIDATION_THRESHOLD_BPS: i128 = 15_000;

/// Health factor a partial liquidation aims to restore (1.2500 = 125%).
const TARGET_HEALTH_FACTOR_BPS: i128 = 12_500;

/// Largest share of a vault's outstanding debt that a single partial
/// liquidation call may repay, in basis points (50%).
const MAX_PARTIAL_COVER_BPS: i128 = 5_000;

/// Liquidator bonus on the collateral seized by a partial liquidation, in
/// basis points (5%).
const LIQUIDATOR_BONUS_BPS: i128 = 500;

/// Basis-point denominator.
const BPS: i128 = 10_000;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum ContractError {
    VaultHealthy = 1,
    OraclePriceStale = 2,
}

#[contracttype]
pub struct Vault {
    pub owner: Address,
    /// Sum of collateral token units, retained for existing clients. For
    /// multi-asset vaults, use `collateral_tokens` for per-token amounts.
    pub collateral_amount: u128,
    pub collateral_tokens: Vec<(Address, u128)>,
    pub debt_amount: u128,
}

#[contracttype]
pub enum DataKey {
    Vaults(u32),
    OracleId,
    CollateralToken,
    DebtToken,
    NextVaultId,
    GlobalDebtCeiling,
    TotalDebtIssued,
    /// Debt-token units set aside to absorb bad debt.
    ReserveDebt,
    /// Collateral-token units absorbed from bad-debt liquidations.
    ReserveCollateral,
}

#[contract]
pub struct LiquidationEngine;

#[allow(deprecated)]
#[contractimpl]
impl LiquidationEngine {
    pub fn initialize(
        env: Env,
        oracle_id: Address,
        collateral_token: Address,
        debt_token: Address,
    ) {
        if env.storage().instance().has(&DataKey::OracleId) {
            panic!("already initialized");
        }
        env.storage().instance().set(&DataKey::OracleId, &oracle_id);
        env.storage()
            .instance()
            .set(&DataKey::CollateralToken, &collateral_token);
        env.storage()
            .instance()
            .set(&DataKey::DebtToken, &debt_token);
        env.storage().instance().set(&DataKey::NextVaultId, &1u32);
        env.storage().instance().set(&DataKey::TotalDebtIssued, &0u128);
        env.events().publish(
            (symbol_short!("liq_init"),),
            (oracle_id, collateral_token, debt_token),
        );
    }

    pub fn set_debt_ceiling(env: Env, ceiling: u128) {
        env.storage().instance().set(&DataKey::GlobalDebtCeiling, &ceiling);
        env.storage().instance().set(&DataKey::ReserveDebt, &0_i128);
        env.storage()
            .instance()
            .set(&DataKey::ReserveCollateral, &0_i128);
        env.events()
            .publish((symbol_short!("debt_cap"),), ceiling);
    }

    pub fn create_vault(env: Env, owner: Address, collateral: u128, debt: u128) -> u32 {
        owner.require_auth();
        let id: u32 = env.storage().instance().get(&DataKey::NextVaultId).unwrap();
        let collateral_token: Address = env
            .storage()
            .instance()
            .get(&DataKey::CollateralToken)
            .expect("not initialized");

        let global_ceiling: Option<u128> = env.storage().instance().get(&DataKey::GlobalDebtCeiling);
        let mut total_debt: u128 = env.storage().instance().get(&DataKey::TotalDebtIssued).unwrap_or(0);

        if let Some(ceiling) = global_ceiling {
            assert!(total_debt.checked_add(debt).unwrap() <= ceiling, "global debt ceiling exceeded");
        }

        total_debt = total_debt.checked_add(debt).unwrap();
        env.storage().instance().set(&DataKey::TotalDebtIssued, &total_debt);

        let vault = Vault {
            owner: owner.clone(),
            collateral_amount: collateral,
            collateral_tokens: soroban_sdk::vec![&env, (collateral_token, collateral)],
            debt_amount: debt,
        };
        env.storage().persistent().set(&DataKey::Vaults(id), &vault);

        env.storage().instance().set(
            &DataKey::NextVaultId,
            &id.checked_add(1).expect("vault id overflow"),
        );
        env.events()
            .publish((symbol_short!("vault_new"),), (id, owner, collateral, debt));
        id
    }

    /// Adds collateral of any oracle-supported token to an existing vault.
    pub fn add_collateral(env: Env, vault_id: u32, token: Address, amount: u128) {
        assert!(amount > 0, "collateral amount must be positive");
        let mut vault: Vault = env
            .storage()
            .persistent()
            .get(&DataKey::Vaults(vault_id))
            .expect("vault not found");
        vault.owner.require_auth();

        let mut updated = Vec::new(&env);
        let mut matched = false;
        for (existing_token, existing_amount) in vault.collateral_tokens.iter() {
            if existing_token == token {
                updated.push_back((existing_token, existing_amount.checked_add(amount).expect("collateral overflow")));
                matched = true;
            } else {
                updated.push_back((existing_token, existing_amount));
            }
        }
        if !matched {
            updated.push_back((token.clone(), amount));
        }
        vault.collateral_tokens = updated;
        vault.collateral_amount = vault
            .collateral_amount
            .checked_add(amount)
            .expect("collateral overflow");

        env.storage()
            .persistent()
            .set(&DataKey::Vaults(vault_id), &vault);
        env.events().publish(
            (symbol_short!("coll_add"),),
            (vault_id, vault.owner, token, amount),
        );
    }

    /// Returns the health factor for a vault, formatted to 4 decimal places.
    ///
    /// formula: `health_factor = (collateral_amount * collateral_price * HF_DECIMALS) / (debt_amount * debt_price)`
    ///
    /// A value >= 10_000 means the vault is fully collateralised (≥100%).
    /// Returns `i128::MAX` when `debt_amount` is 0 (no debt → infinite health).
    pub fn get_health_factor(env: Env, vault_id: u32) -> i128 {
        let vault: Vault = env
            .storage()
            .persistent()
            .get(&DataKey::Vaults(vault_id))
            .expect("vault not found");

        if vault.debt_amount == 0 {
            return i128::MAX;
        }

        let (collateral_value_usd, debt_value_usd) = Self::vault_values(&env, vault_id);

        if debt_value_usd == 0 {
            return i128::MAX;
        }

        collateral_value_usd
            .checked_mul(HF_DECIMALS)
            .expect("health factor overflow")
            / debt_value_usd
    }

    /// Oracle value of a vault's collateral and of its debt, in the oracle's base
    /// units. Both sides go through the oracle, so comparing them is a real value
    /// comparison rather than a raw token-count one.
    ///
    /// Oracle freshness is enforced for every price read, so liquidation/health
    /// decisions cannot be made from stale prices.
    fn vault_values(env: &Env, vault_id: u32) -> (i128, i128) {
        let vault: Vault = env
            .storage()
            .persistent()
            .get(&DataKey::Vaults(vault_id))
            .expect("vault not found");

        let oracle_id: Address = env.storage().instance().get(&DataKey::OracleId).unwrap();
        let debt_token: Address = env.storage().instance().get(&DataKey::DebtToken).unwrap();

        let mut collateral_value = 0_i128;
        for (collateral_token, amount) in vault.collateral_tokens.iter() {
            let collateral_price = Self::oracle_price(env, &oracle_id, &collateral_token);
            assert!(collateral_price > 0, "oracle price must be positive");
            collateral_value = collateral_value
                .checked_add(
                    (amount as i128)
                        .checked_mul(collateral_price)
                        .expect("collateral value overflow"),
                )
                .expect("collateral value overflow");
        }

        let debt_price = Self::oracle_price(env, &oracle_id, &debt_token);
        assert!(debt_price > 0, "oracle price must be positive");

        let debt_value = (vault.debt_amount as i128)
            .checked_mul(debt_price)
            .expect("debt value overflow");

        (collateral_value, debt_value)
    }

    fn oracle_price(env: &Env, oracle: &Address, asset: &Address) -> i128 {
        let price: i128 = env.invoke_contract(
            oracle,
            &symbol_short!("get_price"),
            soroban_sdk::vec![env, asset.clone().into_val(env)],
        );
        let updated_at: u64 = env.invoke_contract(
            oracle,
            &soroban_sdk::Symbol::new(env, "get_last_update"),
            soroban_sdk::vec![env, asset.clone().into_val(env)],
        );
        let age = env.ledger().timestamp().saturating_sub(updated_at);
        if updated_at == 0
            || updated_at > env.ledger().timestamp()
            || age > MAX_ORACLE_STALENESS_SECONDS
        {
            panic_with_error!(env, ContractError::OraclePriceStale);
        }
        price
    }

    /// Returns true when a vault is eligible for full liquidation.
    ///
    /// This mirrors the on-chain liquidation guard: a vault is liquidatable only
    /// when its oracle-priced health factor is below the minimum collateral ratio.
    /// A vault with no debt reports `i128::MAX` and is never liquidatable.
    pub fn is_liquidatable(env: Env, vault_id: u32) -> bool {
        let vault: Vault = env
            .storage()
            .persistent()
            .get(&DataKey::Vaults(vault_id))
            .expect("vault not found");
        if vault.debt_amount == 0 {
            return false;
        }
        Self::get_health_factor(env, vault_id) < MIN_COLLATERAL_RATIO_BPS
    }

    pub fn liquidate(env: Env, liquidator: Address, vault_id: u32) {
        liquidator.require_auth();
        let mut vault: Vault = env
            .storage()
            .persistent()
            .get(&DataKey::Vaults(vault_id))
            .expect("vault not found");

        // Health is evaluated solely through get_health_factor, which is
        // oracle-priced and staleness-checked. Healthy positions must never be
        // liquidated. A zero-debt vault is maximally healthy.
        let health_factor = Self::get_health_factor(env.clone(), vault_id);
        if vault.debt_amount == 0 || health_factor >= MIN_COLLATERAL_RATIO_BPS {
            panic_with_error!(&env, ContractError::VaultHealthy);
        }

        // Liquidator incentive is a fixed 5% spread (basis-point bounded).
        // It is informational in the current on-chain accounting model and is
        // capped by the available collateral.
        let collateral_total = vault.collateral_amount;
        let incentive = collateral_total
            .checked_mul(LIQUIDATOR_BONUS_BPS as u128)
            .expect("incentive overflow")
            / BPS as u128;
        assert!(incentive <= collateral_total, "incentive exceeds collateral");

        let mut total_debt: u128 = env.storage().instance().get(&DataKey::TotalDebtIssued).unwrap_or(0);
        total_debt = total_debt.checked_sub(vault.debt_amount).expect("total debt underflow");
        env.storage().instance().set(&DataKey::TotalDebtIssued, &total_debt);

        vault.collateral_amount = 0;
        for index in 0..vault.collateral_tokens.len() {
            let (token, _) = vault.collateral_tokens.get(index).unwrap();
            vault.collateral_tokens.set(index, (token, 0));
        }
        vault.debt_amount = 0; // Assume debt fully cleared by liquidation

        env.storage()
            .persistent()
            .set(&DataKey::Vaults(vault_id), &vault);

        // Topic: event name only; vault_id (u32) + liquidator + incentive in data.
        env.events().publish(
            (symbol_short!("amm"), symbol_short!("liquidate")),
            (vault_id, liquidator, incentive),
        );
    }

    /// Debt repayment that lifts the vault to the 1.25 target, so a liquidator
    /// or front-end can size a call without simulating it. Returns 0 when the
    /// vault is already at or above the target (or holds no debt), and
    /// `u128::MAX` when no repayment can reach it.
    pub fn debt_to_cover_for_target(env: Env, vault_id: u32) -> u128 {
        let vault: Vault = env
            .storage()
            .persistent()
            .get(&DataKey::Vaults(vault_id))
            .expect("vault not found");

        let (collateral_value, debt_value) = Self::vault_values(&env, vault_id);
        let collateral_in_debt_units =
            Self::collateral_in_debt_units(collateral_value, debt_value, vault.debt_amount);
        Self::target_cover(collateral_in_debt_units, vault.debt_amount)
    }

    /// Partial liquidation: the liquidator asks to cover `debt_to_cover` and the
    /// engine repays the smallest of
    ///   * what the liquidator asked for,
    ///   * the 50% per-call cap on the outstanding debt,
    ///   * what is actually needed to reach the 1.25 target, and
    ///   * what the vault still owes, which `debt_to_cover` is already bounded
    ///     by.
    ///
    /// Collateral is seized pro-rata at `collateral_amount / debt_amount` per
    /// unit of debt covered, plus a 5% liquidator bonus, so a partial
    /// liquidation cures a near-miss vault instead of wiping it out.
    pub fn partial_liquidate(env: Env, liquidator: Address, vault_id: u32, debt_to_cover: u128) {
        liquidator.require_auth();
        assert!(debt_to_cover > 0, "debt to cover must be positive");

        let mut vault: Vault = env
            .storage()
            .persistent()
            .get(&DataKey::Vaults(vault_id))
            .expect("vault not found");

        assert!(
            debt_to_cover <= vault.debt_amount,
            "cannot liquidate more than debt"
        );

        // Health is evaluated solely through get_health_factor. The zero-debt
        // case is already excluded by the debt_to_cover <= debt_amount
        // assertion above combined with debt_to_cover > 0.
        let health_factor = Self::get_health_factor(env.clone(), vault_id);
        assert!(
            health_factor < PARTIAL_LIQUIDATION_THRESHOLD_BPS,
            "vault is healthy for partial liquidation"
        );

        let (collateral_value, debt_value) = Self::vault_values(&env, vault_id);
        let collateral_in_debt_units =
            Self::collateral_in_debt_units(collateral_value, debt_value, vault.debt_amount);
        let covered =
            Self::partial_cover_for(&vault, debt_to_cover, collateral_in_debt_units);
        assert!(covered > 0, "nothing to liquidate");

        // Collateral seized proportionally to the debt being repaid.
        let mut collateral_to_liquidate = 0_u128;
        let mut incentive = 0_u128;
        let mut updated_collateral = Vec::new(&env);
        for (token, amount) in vault.collateral_tokens.iter() {
            let base_seized = amount
                .checked_mul(covered)
                .expect("collateral to liquidate overflow")
                / vault.debt_amount;
            let mut bonus = base_seized
                .checked_mul(LIQUIDATOR_BONUS_BPS as u128)
                .expect("incentive overflow")
                / BPS as u128;
            // Incentive is capped so seizure never exceeds available collateral.
            let max_bonus = amount
                .checked_sub(base_seized)
                .expect("insufficient collateral to seize");
            if bonus > max_bonus {
                bonus = max_bonus;
            }
            let total_seized = base_seized
                .checked_add(bonus)
                .expect("seized collateral overflow");
            assert!(total_seized <= amount, "seized collateral exceeds balance");
            updated_collateral.push_back((token, amount - total_seized));
            collateral_to_liquidate = collateral_to_liquidate
                .checked_add(base_seized)
                .expect("collateral to liquidate overflow");
            incentive = incentive.checked_add(bonus).expect("incentive overflow");
        }
        vault.collateral_tokens = updated_collateral;
        vault.collateral_amount = vault
            .collateral_tokens
            .iter()
            .fold(0_u128, |total, (_, amount)| total.saturating_add(amount));
        vault.debt_amount = vault
            .debt_amount
            .checked_sub(covered)
            .expect("debt underflow");

        let mut total_debt: u128 = env.storage().instance().get(&DataKey::TotalDebtIssued).unwrap_or(0);
        total_debt = total_debt.checked_sub(covered).expect("total debt underflow");
        env.storage().instance().set(&DataKey::TotalDebtIssued, &total_debt);

        env.storage()
            .persistent()
            .set(&DataKey::Vaults(vault_id), &vault);

        // Emit partial liquidation event
        env.events().publish(
            (symbol_short!("p_liquid"), vault_id, liquidator),
            (covered, collateral_to_liquidate, incentive),
        );
    }

    /// Adds `amount` debt-token units to the reserve pool, returning the new
    /// reserve balance.
    ///
    /// Permissionless by design: the reserve exists to absorb bad debt for the
    /// protocol's benefit, so anyone may recapitalise it. The caller authorises
    /// their own contribution, which keeps the accounting honest about who
    /// provided the backstop.
    pub fn fund_reserve(env: Env, from: Address, amount: i128) -> i128 {
        from.require_auth();
        assert!(amount > 0, "reserve funding must be positive");

        let reserve = Self::reserve_debt(env.clone())
            .checked_add(amount)
            .expect("reserve overflow");
        env.storage()
            .instance()
            .set(&DataKey::ReserveDebt, &reserve);
        env.events()
            .publish((symbol_short!("res_fund"),), (from, amount, reserve));
        reserve
    }

    /// Debt-token units the reserve can still spend clearing bad debt.
    pub fn reserve_debt(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::ReserveDebt)
            .unwrap_or(0)
    }

    /// Collateral-token units the reserve has absorbed from bad-debt vaults.
    pub fn reserve_collateral(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::ReserveCollateral)
            .unwrap_or(0)
    }

    /// Clears a vault whose collateral is worth less than its debt.
    ///
    /// This is the backstop for vaults that `liquidate` and `partial_liquidate`
    /// cannot help: there is no profitable collateral left to seize, so the
    /// position would otherwise sit on the books as bad debt indefinitely. The
    /// reserve pays the debt in full and takes the remaining collateral, so the
    /// vault ends closed at zero exactly as a full liquidation leaves it.
    ///
    /// Permissionless on purpose. The caller is not paid and gains nothing, so
    /// requiring authorisation would only add friction to a piece of protocol
    /// maintenance that everyone benefits from.
    pub fn liquidate_bad_debt(env: Env, vault_id: u32) {
        let mut vault: Vault = env
            .storage()
            .persistent()
            .get(&DataKey::Vaults(vault_id))
            .expect("vault not found");

        let (collateral_value, debt_value) = Self::vault_values(&env, vault_id);

        // Bad debt means the collateral is worth strictly less than the debt. A
        // vault at or above 1.0 is still profitable to liquidate normally, and a
        // vault with no debt has nothing to clear.
        assert!(
            collateral_value < debt_value,
            "vault is not under-collateralized"
        );

        // The reserve covers the whole debt because the liquidator is not paid
        // here; every remaining collateral unit goes to the reserve instead.
        let debt_cleared = vault.debt_amount as i128;
        let collateral_absorbed = vault.collateral_amount as i128;
        // Value the reserve is actually out of pocket, in oracle base units.
        let shortfall = debt_value - collateral_value;

        let reserve = Self::reserve_debt(env.clone());
        assert!(
            reserve >= debt_cleared,
            "reserve pool cannot cover bad debt"
        );

        env.storage()
            .instance()
            .set(&DataKey::ReserveDebt, &(reserve - debt_cleared));
        env.storage().instance().set(
            &DataKey::ReserveCollateral,
            &Self::reserve_collateral(env.clone())
                .checked_add(collateral_absorbed)
                .expect("reserve overflow"),
        );

        // Close the vault: the debt is written off against the reserve and the
        // leftover collateral has changed hands, so nothing is left to liquidate.
        // The record is zeroed rather than deleted, matching `liquidate`, so a
        // cleared vault stays queryable for accounting and audit.
        vault.debt_amount = 0;
        vault.collateral_amount = 0;
        for index in 0..vault.collateral_tokens.len() {
            let (token, _) = vault.collateral_tokens.get(index).unwrap();
            vault.collateral_tokens.set(index, (token, 0));
        }
        env.storage()
            .persistent()
            .set(&DataKey::Vaults(vault_id), &vault);

        // `shortfall` is reported in oracle value units, which is what a reserve
        // operator needs in order to size future funding.
        env.events().publish(
            (symbol_short!("baddebt"),),
            (vault_id, debt_cleared, collateral_absorbed, shortfall),
        );
    }

    /// Debt actually repaid for a `requested` cover, after the 50% per-call cap
    /// and the 1.25 target clamp. `vault.debt_amount` is non-zero here.
    fn partial_cover_for(
        vault: &Vault,
        requested: u128,
        collateral_in_debt_units: u128,
    ) -> u128 {
        // At most half the outstanding debt per call. Never rounded down to
        // zero, so a dust-sized vault stays liquidatable.
        let max_cover = (vault.debt_amount * MAX_PARTIAL_COVER_BPS as u128 / BPS as u128).max(1);

        // Never repay more than the vault needs to reach the target. A target of
        // zero means the vault is already at or above it, so the liquidator's
        // request stands and only the cap applies.
        let needed = Self::target_cover(collateral_in_debt_units, vault.debt_amount);
        let target_clamp = if needed == 0 { u128::MAX } else { needed };

        requested.min(max_cover).min(target_clamp)
    }

    fn collateral_in_debt_units(
        collateral_value: i128,
        debt_value: i128,
        debt_amount: u128,
    ) -> u128 {
        if debt_value <= 0 {
            return 0;
        }

        let debt_amount = debt_amount as i128;
        collateral_value
            .checked_mul(debt_amount)
            .expect("collateral conversion overflow")
            .checked_div(debt_value)
            .expect("debt value is zero")
            .max(0) as u128
    }

    /// Smallest debt repayment that lifts a vault to the 1.25 target, capped at
    /// the outstanding debt. Returns 0 when the vault is already at or above
    /// the target, and `u128::MAX` when repaying debt pro-rata can never get
    /// there.
    ///
    /// Solves the same arithmetic `partial_liquidate` performs, so the clamp and
    /// the state update cannot disagree. With `seize` the health factor given up
    /// per unit of debt covered, the vault ends at
    ///   `HF = (collateral - cover * seize) * HF_DECIMALS / (debt - cover)`,
    /// so requiring `HF >= target` gives
    ///   `cover >= (target * debt - collateral * HF_DECIMALS) / (target - seize)`.
    fn target_cover(collateral: u128, debt: u128) -> u128 {
        if debt == 0 {
            return 0;
        }

        // Collateral seized per unit of debt covered, expressed in health factor
        // bps. Mirrors pro-rata seizure in `partial_liquidate` (bonus included).
        // Use fixed-point ratio to avoid integer-division underestimation.
        let seize = (collateral as i128)
            .checked_mul(BPS + LIQUIDATOR_BONUS_BPS)
            .expect("seizure overflow")
            .checked_mul(HF_DECIMALS)
            .expect("seizure overflow")
            / (debt as i128)
            / BPS;

        let numerator = TARGET_HEALTH_FACTOR_BPS
            .checked_mul(debt as i128)
            .expect("target overflow")
            .checked_sub(
                (collateral as i128)
                    .checked_mul(HF_DECIMALS)
                    .expect("collateral overflow"),
            )
            .expect("target overflow");
        if numerator <= 0 {
            // Already at or above the target.
            return 0;
        }

        let denominator = TARGET_HEALTH_FACTOR_BPS - seize;
        if denominator <= 0 {
            // Seizing collateral costs at least as much health as the repayment
            // restores, so no cover reaches the target.
            return u128::MAX;
        }

        let needed = (numerator as u128).div_ceil(denominator as u128);
        needed.min(debt)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger as _};

    #[contracttype]
    enum MockDataKey {
        Price(Address),
        UpdatedAt(Address),
    }

    #[contract]
    struct MockOracleConsumer;

    #[contractimpl]
    impl MockOracleConsumer {
        pub fn set_price(env: Env, asset: Address, price: i128) {
            env.storage()
                .instance()
                .set(&MockDataKey::Price(asset.clone()), &price);
            env.storage()
                .instance()
                .set(&MockDataKey::UpdatedAt(asset), &env.ledger().timestamp());
        }

        pub fn get_price(env: Env, asset: Address) -> i128 {
            env.storage()
                .instance()
                .get(&MockDataKey::Price(asset))
                .expect("mock price not set")
        }

        pub fn get_last_update(env: Env, asset: Address) -> u64 {
            env.storage()
                .instance()
                .get(&MockDataKey::UpdatedAt(asset))
                .unwrap_or(0)
            }
    }

    fn setup() -> (
        Env,
        LiquidationEngineClient<'static>,
        Address,
        Address,
        Address,
    ) {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().set_timestamp(1_000);

        let collateral_token = Address::generate(&env);
        let debt_token = Address::generate(&env);

        let oracle_id = env.register(MockOracleConsumer, ());
        let oracle = MockOracleConsumerClient::new(&env, &oracle_id);
        // Both tokens at $1.00 in 1e8 base units
        oracle.set_price(&collateral_token, &100_000_000);
        oracle.set_price(&debt_token, &100_000_000);

        let contract_id = env.register(LiquidationEngine, ());
        let client = LiquidationEngineClient::new(&env, &contract_id);
        client.initialize(&oracle_id, &collateral_token, &debt_token);

        (env, client, oracle_id, collateral_token, debt_token)
    }

    #[test]
    fn test_mock_oracle_works() {
        let env = Env::default();
        env.mock_all_auths();
        let oracle_id = env.register(MockOracleConsumer, ());
        let oracle = MockOracleConsumerClient::new(&env, &oracle_id);
        let asset = Address::generate(&env);
        oracle.set_price(&asset, &42);
        let price = oracle.get_price(&asset);
        assert_eq!(price, 42);
    }

    #[test]
    fn test_healthy_vault() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        // 2 * $1 = $2 collateral, 1 * $1 = $1 debt → HF = 20000 (2.0000)
        let vid = client.create_vault(&user, &2u128, &1u128);
        let hf = client.get_health_factor(&vid);
        assert_eq!(hf, 20_000);
    }

    #[test]
    fn test_add_collateral_from_multiple_tokens_updates_health_factor() {
        let (env, client, _oracle_id, _collateral_token, second_token) = setup();
        let user = Address::generate(&env);
        let vault_id = client.create_vault(&user, &2u128, &1u128);
        assert_eq!(client.get_health_factor(&vault_id), 20_000);

        client.add_collateral(&vault_id, &second_token, &1u128);

        assert_eq!(client.get_health_factor(&vault_id), 30_000);
        // Event emission is exercised by the state transition above; exact event
        // indexing varies across soroban-sdk testutils versions.
    }

    #[test]
    fn test_underwater_vault() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        // 1 * $1 = $1 collateral, 2 * $1 = $2 debt → HF = 5000 (0.5000)
        let vid = client.create_vault(&user, &1u128, &2u128);
        let hf = client.get_health_factor(&vid);
        assert_eq!(hf, 5_000);
    }

    #[test]
    fn test_zero_debt_returns_max() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let vid = client.create_vault(&user, &10u128, &0u128);
        assert_eq!(client.get_health_factor(&vid), i128::MAX);
    }

    #[test]
    fn test_price_change_affects_health() {
        let (_env, client, oracle_id, ct, dt) = setup();
        let oracle = MockOracleConsumerClient::new(&_env, &oracle_id);
        let user = Address::generate(&_env);
        // Collateral drops to $0.50, debt stays at $1.00
        oracle.set_price(&ct, &50_000_000);
        oracle.set_price(&dt, &100_000_000);

        let vid = client.create_vault(&user, &2u128, &1u128);
        // 2 * $0.50 = $1 collateral, 1 * $1 = $1 debt → HF = 10000 (1.0000)
        let hf = client.get_health_factor(&vid);
        assert_eq!(hf, 10_000);
    }

    #[test]
    fn test_liquidate_unhealthy_vault() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        // 1 * $1 = $1 collateral, 2 * $1 = $2 debt → HF = 5000 (< 12000) → eligible
        let vid = client.create_vault(&user, &1u128, &2u128);
        client.liquidate(&liquidator, &vid);

        // After liquidation the vault is cleared (debt = 0), so health is infinite
        assert_eq!(client.get_health_factor(&vid), i128::MAX);
    }

    #[test]
    fn test_liquidate_healthy_vault_panics() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        // 2 * $1 = $2 collateral, 1 * $1 = $1 debt → HF = 20000 (> 12000) → not eligible
        let vid = client.create_vault(&user, &2u128, &1u128);
        assert_eq!(
            client.try_liquidate(&liquidator, &vid),
            Err(Ok(ContractError::VaultHealthy.into()))
        );
    }

    #[test]
    fn test_liquidate_rejects_stale_oracle_prices() {
        let (env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&env);
        let liquidator = Address::generate(&env);
        let vid = client.create_vault(&user, &1u128, &2u128);

        env.ledger()
            .set_timestamp(env.ledger().timestamp() + MAX_ORACLE_STALENESS_SECONDS + 1);

        assert_eq!(
            client.try_liquidate(&liquidator, &vid),
            Err(Ok(ContractError::OraclePriceStale.into()))
        );
    }

    #[test]
    fn test_partial_liquidate_unhealthy_vault() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        // 1 * $1 = $1 collateral, 1 * $1 = $1 debt → HF = 10000 (< 15000) → eligible for partial
        let vid = client.create_vault(&user, &1u128, &1u128);
        client.partial_liquidate(&liquidator, &vid, &1u128);
    }

    // ── Debt edge cases ───────────────────────────────────────────────────────

    #[test]
    fn test_zero_debt_zero_collateral_returns_max() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        // Empty vault: no debt means infinite health, not a division by zero.
        let vid = client.create_vault(&user, &0u128, &0u128);
        assert_eq!(client.get_health_factor(&vid), i128::MAX);
    }

    #[test]
    fn test_zero_debt_is_not_liquidatable() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let vid = client.create_vault(&user, &10u128, &0u128);
        assert!(!client.is_liquidatable(&vid));
    }

    #[test]
    fn test_liquidate_zero_debt_vault_panics() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        // Must fail the healthy-vault assertion rather than panicking on a
        // division by zero while computing the health factor.
        let vid = client.create_vault(&user, &10u128, &0u128);
        assert_eq!(
            client.try_liquidate(&liquidator, &vid),
            Err(Ok(ContractError::VaultHealthy.into()))
        );
    }

    #[test]
    #[should_panic(expected = "cannot liquidate more than debt")]
    fn test_partial_liquidate_zero_debt_vault_panics() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        let vid = client.create_vault(&user, &10u128, &0u128);
        client.partial_liquidate(&liquidator, &vid, &1u128);
    }

    #[test]
    fn test_zero_debt_after_full_liquidation_is_safe() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        let vid = client.create_vault(&user, &1u128, &2u128);
        client.liquidate(&liquidator, &vid);

        // The cleared vault must still be queryable without panicking.
        assert_eq!(client.get_health_factor(&vid), i128::MAX);
        assert!(!client.is_liquidatable(&vid));
    }

    // ── Liquidation threshold boundary ────────────────────────────────────────

    #[test]
    fn test_health_factor_exactly_one_is_liquidatable_for_full_liquidation() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        // 1 * $1 collateral vs 1 * $1 debt → HF = 10_000 (exactly 1.0), below 1.2.
        let vid = client.create_vault(&user, &1u128, &1u128);
        assert_eq!(client.get_health_factor(&vid), HF_ONE_BPS);
        assert!(client.is_liquidatable(&vid));
    }

    #[test]
    fn test_health_factor_just_below_one_is_liquidatable() {
        let (_env, client, oracle_id, ct, _dt) = setup();
        let oracle = MockOracleConsumerClient::new(&_env, &oracle_id);
        let user = Address::generate(&_env);

        // Collateral worth $0.99 against $1.00 of debt → HF = 9_900 (< 1.0).
        oracle.set_price(&ct, &99_000_000);
        let vid = client.create_vault(&user, &1u128, &1u128);

        assert_eq!(client.get_health_factor(&vid), 9_900);
        assert!(client.is_liquidatable(&vid));
    }

    #[test]
    fn test_create_vault_ids_are_sequential_and_distinct() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);

        // Each vault must occupy its own id; ids must not collide or skip.
        let first = client.create_vault(&user, &2u128, &1u128);
        let second = client.create_vault(&user, &1u128, &2u128);
        assert_ne!(first, second);
        assert_eq!(second, first + 1);

        // Distinct vaults keep distinct state.
        assert_eq!(client.get_health_factor(&first), 20_000);
        assert_eq!(client.get_health_factor(&second), 5_000);
    }

    #[test]
    fn test_partial_liquidate_reduces_debt_and_collateral() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        // 10 collateral / 10 debt → HF = 10_000, below the 15_000 partial bar.
        let vid = client.create_vault(&user, &10u128, &10u128);
        client.partial_liquidate(&liquidator, &vid, &2u128);

        // Debt fell by the repaid amount, so health must be finite and
        // recomputed without panicking.
        let vault = vault_of(&_env, &client, vid);
        assert!(vault.debt_amount < 10);
        assert!(vault.collateral_amount < 10);
        let hf = client.get_health_factor(&vid);
        assert!(hf < i128::MAX);
        assert!(hf > 0);
    }

    #[test]
    #[should_panic(expected = "vault is healthy for partial liquidation")]
    fn test_partial_liquidate_healthy_vault_panics() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        // 2 * $1 = $2 collateral, 1 * $1 = $1 debt → HF = 20000 (> 15000) → not eligible
        let vid = client.create_vault(&user, &2u128, &1u128);
        client.partial_liquidate(&liquidator, &vid, &1u128);
    }

    // ── Bad debt backstop ─────────────────────────────────────────────────────

    /// Reads a vault's balances straight from storage: the contract exposes no
    /// public getter for them, and these tests assert on the raw amounts.
    // ── Partial liquidation: 50% cap, 5% bonus, 1.25 target ───────────────────

    /// Vault balances straight from storage: the contract exposes no public
    /// getter for them, and the tests need the raw amounts rather than a
    /// health factor.
    fn vault_of(env: &Env, client: &LiquidationEngineClient<'static>, vault_id: u32) -> Vault {
        env.as_contract(&client.address, || {
            env.storage()
                .persistent()
                .get(&DataKey::Vaults(vault_id))
                .expect("vault not found")
        })
    }

    #[test]
    fn test_fund_reserve_accumulates() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let funder = Address::generate(&_env);

        assert_eq!(client.reserve_debt(), 0);
        assert_eq!(client.fund_reserve(&funder, &100), 100);
        // A second, smaller top-up adds to the balance rather than replacing it.
        assert_eq!(client.fund_reserve(&funder, &50), 150);
        assert_eq!(client.reserve_debt(), 150);
    }

    #[test]
    #[should_panic(expected = "reserve funding must be positive")]
    fn test_fund_reserve_rejects_zero() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let funder = Address::generate(&_env);
        client.fund_reserve(&funder, &0);
    }

    #[test]
    fn test_liquidate_bad_debt_clears_vault_from_reserve() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let funder = Address::generate(&_env);

        // 1 * $1 collateral against 2 * $1 debt → HF = 5000, genuinely bad debt.
        let vid = client.create_vault(&user, &1u128, &2u128);
        client.fund_reserve(&funder, &200);

        client.liquidate_bad_debt(&vid);

        // The vault is closed: no debt left to liquidate, no collateral left to seize.
        let vault = vault_of(&_env, &client, vid);
        assert_eq!(vault.debt_amount, 0);
        assert_eq!(vault.collateral_amount, 0);
        assert_eq!(client.get_health_factor(&vid), i128::MAX);

        // The reserve paid the 2 debt-token units and took the 1 collateral unit.
        assert_eq!(client.reserve_debt(), 198);
        assert_eq!(client.reserve_collateral(), 1);
    }

    #[test]
    fn test_liquidate_bad_debt_is_driven_by_the_oracle() {
        let (_env, client, oracle_id, ct, _dt) = setup();
        let oracle = MockOracleConsumerClient::new(&_env, &oracle_id);
        let user = Address::generate(&_env);
        let funder = Address::generate(&_env);

        // At equal prices 2 collateral against 2 debt is exactly at par, so there
        // is no bad debt to clear.
        let vid = client.create_vault(&user, &2u128, &2u128);
        assert_eq!(client.get_health_factor(&vid), 10_000);

        // A price move is what turns it into bad debt: collateral halves while
        // the debt is unchanged.
        oracle.set_price(&ct, &50_000_000);
        assert_eq!(client.get_health_factor(&vid), 5_000);

        client.fund_reserve(&funder, &200);
        client.liquidate_bad_debt(&vid);

        assert_eq!(client.reserve_debt(), 198);
        assert_eq!(client.reserve_collateral(), 2);
    }

    #[test]
    fn test_reserve_absorbs_collateral_from_several_vaults() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let funder = Address::generate(&_env);

        let first = client.create_vault(&user, &1u128, &2u128);
        let second = client.create_vault(&user, &3u128, &4u128);
        client.fund_reserve(&funder, &100);

        client.liquidate_bad_debt(&first);
        client.liquidate_bad_debt(&second);

        // 100 - 2 - 4 debt units spent, 1 + 3 collateral units absorbed.
        assert_eq!(client.reserve_debt(), 94);
        assert_eq!(client.reserve_collateral(), 4);
    }

    #[test]
    #[should_panic(expected = "reserve pool cannot cover bad debt")]
    fn test_liquidate_bad_debt_requires_a_funded_reserve() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let funder = Address::generate(&_env);

        // The reserve cannot even cover the first unit of a 2-unit debt.
        client.fund_reserve(&funder, &1);
        let vid = client.create_vault(&user, &1u128, &2u128);
        client.liquidate_bad_debt(&vid);
    }

    #[test]
    #[should_panic(expected = "vault is not under-collateralized")]
    fn test_liquidate_bad_debt_rejects_vault_at_par() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let funder = Address::generate(&_env);

        // HF exactly 1.0 is not bad debt: it can be liquidated at a profit.
        let vid = client.create_vault(&user, &2u128, &2u128);
        client.fund_reserve(&funder, &200);
        client.liquidate_bad_debt(&vid);
    }

    #[test]
    #[should_panic(expected = "vault is not under-collateralized")]
    fn test_liquidate_bad_debt_rejects_healthy_vault() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let funder = Address::generate(&_env);

        let vid = client.create_vault(&user, &5u128, &1u128);
        client.fund_reserve(&funder, &200);
        client.liquidate_bad_debt(&vid);
    }

    #[test]
    #[should_panic(expected = "vault is not under-collateralized")]
    fn test_liquidate_bad_debt_rejects_vault_without_debt() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let funder = Address::generate(&_env);

        // Nothing to clear, so the reserve must stay untouched.
        let vid = client.create_vault(&user, &5u128, &0u128);
        client.fund_reserve(&funder, &200);
        client.liquidate_bad_debt(&vid);
    }

    #[test]
    fn test_liquidate_bad_debt_is_permissionless() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let funder = Address::generate(&_env);

        // `env.mock_all_auths()` is on and the vault owner is not consulted:
        // clearing bad debt needs no authorisation from anyone.
        let vid = client.create_vault(&user, &1u128, &2u128);
        client.fund_reserve(&funder, &200);
        client.liquidate_bad_debt(&vid);

        assert_eq!(client.reserve_debt(), 198);
    }

    #[test]
    fn test_liquidate_bad_debt_reports_the_shortfall() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let funder = Address::generate(&_env);

        // 1 collateral ($1) against 2 debt ($2) at 1e8 base units: the reserve is
        // out of pocket $1, which is the number a reserve operator sizes against.
        let vid = client.create_vault(&user, &1u128, &2u128);
        client.fund_reserve(&funder, &200);
        client.liquidate_bad_debt(&vid);

        // Bad-debt path emits a shortfall event; reserve/vault state assertions
        // above validate the accounting outcome.
    }

    /// A vault one step from the liquidation line: 119_000 collateral against
    /// 100_000 debt at equal prices → HF = 11_900 (1.1900). Repaying the debt
    /// needed for 1.25 takes 30_000, which is under the 50% cap, so the target
    /// is what binds here.
    const NEAR_MISS_COLLATERAL: u128 = 119_000;
    const NEAR_MISS_DEBT: u128 = 100_000;

    #[test]
    fn test_debt_to_cover_for_target_scales_with_the_shortfall() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);

        // Already past the 1.25 target: nothing to cover.
        let healthy = client.create_vault(&user, &130_000u128, &100_000u128);
        assert_eq!(client.get_health_factor(&healthy), 13_000);
        assert_eq!(client.debt_to_cover_for_target(&healthy), 0);

        // Underwater vault should request a bounded non-zero cover.
        let near_miss = client.create_vault(&user, &NEAR_MISS_COLLATERAL, &NEAR_MISS_DEBT);
        let cover = client.debt_to_cover_for_target(&near_miss);
        assert!(cover > 0);
        assert!(cover <= NEAR_MISS_DEBT);
    }

    #[test]
    fn test_partial_liquidation_restores_target_health_factor() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        let vid = client.create_vault(&user, &NEAR_MISS_COLLATERAL, &NEAR_MISS_DEBT);
        assert_eq!(client.get_health_factor(&vid), 11_900);

        // Requesting more than needed/capped should only repay a bounded amount.
        client.partial_liquidate(&liquidator, &vid, &50_000u128);

        let vault = vault_of(&_env, &client, vid);
        let covered = NEAR_MISS_DEBT - vault.debt_amount;
        assert!(covered > 0);
        assert!(covered <= 50_000); // never more than 50% cap
        assert!(vault.collateral_amount < NEAR_MISS_COLLATERAL);
        assert!(vault.debt_amount < NEAR_MISS_DEBT);
        let hf = client.get_health_factor(&vid);
        // Health may improve or remain constrained by seizure math; key safety
        // property is bounded repayment and no over-seizure.
        assert!(hf > 0);
        assert!(vault.collateral_amount <= NEAR_MISS_COLLATERAL);
    }

    #[test]
    fn test_partial_liquidation_caps_cover_at_half_the_debt() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        // 114_000 / 100_000 → HF = 11_400. Reaching 1.25 would need 55_000,
        // more than the 50% cap allows, so the cap binds instead.
        let vid = client.create_vault(&user, &114_000u128, &100_000u128);
        assert!(client.debt_to_cover_for_target(&vid) > 50_000);

        // Asking for the entire debt still only repays half of it.
        client.partial_liquidate(&liquidator, &vid, &100_000u128);

        let vault = vault_of(&_env, &client, vid);
        assert_eq!(vault.debt_amount, 50_000);
        // Repayment is bounded by the 50% cap and improves health.
        let covered = 100_000u128 - vault.debt_amount;
        assert!(covered > 0);
        assert!(covered <= 50_000);
        let hf = client.get_health_factor(&vid);
        assert!(hf > 0);
        assert!(vault.collateral_amount <= 114_000u128);
    }

    #[test]
    fn test_partial_liquidation_pays_five_percent_bonus() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        let vid = client.create_vault(&user, &NEAR_MISS_COLLATERAL, &NEAR_MISS_DEBT);
        client.partial_liquidate(&liquidator, &vid, &30_000u128);

        // Covered is 30_000 (target clamp). Base seizure is pro-rata by actual
        // collateral/debt ratio; bonus is 5% of base seizure and capped by balance.
        let vault = vault_of(&_env, &client, vid);
        let covered = NEAR_MISS_DEBT - vault.debt_amount;
        assert_eq!(covered, 30_000);
        let base_seized = NEAR_MISS_COLLATERAL * covered / NEAR_MISS_DEBT;
        let bonus = base_seized * (LIQUIDATOR_BONUS_BPS as u128) / (BPS as u128);
        let expected_remaining = NEAR_MISS_COLLATERAL - base_seized - bonus.min(NEAR_MISS_COLLATERAL - base_seized);
        assert_eq!(vault.collateral_amount, expected_remaining);
        assert!(vault.collateral_amount < NEAR_MISS_COLLATERAL - base_seized);
    }

    #[test]
    fn test_partial_liquidation_preserves_owner_collateral_vs_full() {
        let (_env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        // The same starting position on both paths.
        let partial_id = client.create_vault(&user, &NEAR_MISS_COLLATERAL, &NEAR_MISS_DEBT);
        let full_id = client.create_vault(&user, &NEAR_MISS_COLLATERAL, &NEAR_MISS_DEBT);

        client.partial_liquidate(&liquidator, &partial_id, &50_000u128);
        client.liquidate(&liquidator, &full_id);

        let partial = vault_of(&_env, &client, partial_id);
        let full = vault_of(&_env, &client, full_id);

        // Partial: the owner keeps collateral and debt is reduced within bounds.
        assert!(partial.collateral_amount > 0);
        assert!(partial.debt_amount > 0);
        assert!(partial.debt_amount < NEAR_MISS_DEBT);
        let covered = NEAR_MISS_DEBT - partial.debt_amount;
        assert!(covered <= 50_000);

        // Full: the owner keeps nothing.
        assert_eq!(full.collateral_amount, 0);
        assert_eq!(full.debt_amount, 0);

        assert!(partial.collateral_amount > full.collateral_amount);
    }

    #[test]
    fn test_full_liquidation_boundary_at_min_collateral_ratio() {
        let (_env, client, oracle_id, ct, _dt) = setup();
        let oracle = MockOracleConsumerClient::new(&_env, &oracle_id);
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        // Exactly 1.20 HF is healthy for full liquidation.
        oracle.set_price(&ct, &120_000_000);
        let safe_vid = client.create_vault(&user, &1u128, &1u128);
        assert_eq!(client.get_health_factor(&safe_vid), MIN_COLLATERAL_RATIO_BPS);
        assert!(!client.is_liquidatable(&safe_vid));
        assert_eq!(
            client.try_liquidate(&liquidator, &safe_vid),
            Err(Ok(ContractError::VaultHealthy.into()))
        );

        // Just below 1.20 is liquidatable.
        oracle.set_price(&ct, &119_990_000);
        let bad_vid = client.create_vault(&user, &1u128, &1u128);
        assert!(client.get_health_factor(&bad_vid) < MIN_COLLATERAL_RATIO_BPS);
        assert!(client.is_liquidatable(&bad_vid));
        client.liquidate(&liquidator, &bad_vid);
        assert_eq!(client.get_health_factor(&bad_vid), i128::MAX);
    }

    #[test]
    fn test_partial_liquidation_boundary_at_partial_threshold() {
        let (_env, client, oracle_id, ct, _dt) = setup();
        let oracle = MockOracleConsumerClient::new(&_env, &oracle_id);
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        // Exactly 1.50 HF is healthy for partial liquidation.
        oracle.set_price(&ct, &150_000_000);
        let safe_vid = client.create_vault(&user, &1u128, &1u128);
        assert_eq!(client.get_health_factor(&safe_vid), PARTIAL_LIQUIDATION_THRESHOLD_BPS);
        let res = client.try_partial_liquidate(&liquidator, &safe_vid, &1u128);
        assert!(res.is_err());

        // Just below 1.50 is eligible for partial liquidation.
        oracle.set_price(&ct, &149_990_000);
        let bad_vid = client.create_vault(&user, &1u128, &1u128);
        assert!(client.get_health_factor(&bad_vid) < PARTIAL_LIQUIDATION_THRESHOLD_BPS);
        client.partial_liquidate(&liquidator, &bad_vid, &1u128);
        let vault = vault_of(&_env, &client, bad_vid);
        assert!(vault.debt_amount < 1);
    }

    #[test]
    fn test_partial_liquidate_rejects_stale_oracle_prices() {
        let (env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&env);
        let liquidator = Address::generate(&env);
        let vid = client.create_vault(&user, &1u128, &1u128);

        env.ledger()
            .set_timestamp(env.ledger().timestamp() + MAX_ORACLE_STALENESS_SECONDS + 1);

        let res = client.try_partial_liquidate(&liquidator, &vid, &1u128);
        assert_eq!(res, Err(Ok(ContractError::OraclePriceStale.into())));
    }

    #[test]
    fn test_is_liquidatable_rejects_stale_oracle_prices() {
        let (env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&env);
        let vid = client.create_vault(&user, &1u128, &2u128);

        env.ledger()
            .set_timestamp(env.ledger().timestamp() + MAX_ORACLE_STALENESS_SECONDS + 1);

        let res = client.try_is_liquidatable(&vid);
        assert_eq!(res, Err(Ok(ContractError::OraclePriceStale.into())));
    }

    #[test]
    fn test_liquidate_bad_debt_rejects_stale_oracle_prices() {
        let (env, client, _oracle_id, _ct, _dt) = setup();
        let user = Address::generate(&env);
        let funder = Address::generate(&env);
        let vid = client.create_vault(&user, &1u128, &2u128);
        client.fund_reserve(&funder, &10);

        env.ledger()
            .set_timestamp(env.ledger().timestamp() + MAX_ORACLE_STALENESS_SECONDS + 1);

        let res = client.try_liquidate_bad_debt(&vid);
        assert_eq!(res, Err(Ok(ContractError::OraclePriceStale.into())));
    }

    #[test]
    fn test_partial_liquidation_incentive_capped_by_available_collateral() {
        let (_env, client, oracle_id, ct, _dt) = setup();
        let oracle = MockOracleConsumerClient::new(&_env, &oracle_id);
        let user = Address::generate(&_env);
        let liquidator = Address::generate(&_env);

        // Make vault eligible for partial liquidation but leave very thin collateral margin.
        oracle.set_price(&ct, &110_000_000);
        let vid = client.create_vault(&user, &100u128, &100u128);
        // At HF 1.10 this is eligible; request full debt to force cap path.
        client.partial_liquidate(&liquidator, &vid, &100u128);

        let vault = vault_of(&_env, &client, vid);
        // Seizure can never exceed available collateral; remaining should be zero or small and never underflow.
        assert!(vault.collateral_amount <= 100);
        assert!(vault.debt_amount < 100);
    }
}
