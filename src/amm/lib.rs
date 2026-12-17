#![no_std]

pub mod reentrancy_guard;

#[cfg(test)]
mod constant_product_fuzz;

use reentrancy_guard::ReentrancyGuard;
use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, panic_with_error, symbol_short, Address,
    Env, IntoVal,
};

/// Errors returned by the AMM contract.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub enum ContractError {
    /// The calculated output amount is below the caller's minimum threshold.
    SlippageExceeded = 1,
    /// The caller does not hold enough LP shares to satisfy the withdrawal.
    InsufficientShares = 2,
    /// The pool is paused and cannot process value-moving operations.
    PoolPaused = 3,
    /// The caller is not the pool administrator.
    Unauthorized = 4,
    /// A user-supplied amount was zero or negative.
    InvalidAmount = 5,
    /// The supplied deadline has already passed.
    DeadlineExpired = 6,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    TokenA,
    TokenB,
    ReserveA,
    ReserveB,
    TotalShares,
    Shares(Address),
    Paused,
}

#[contract]
pub struct AMM;

#[allow(deprecated)]
#[contractimpl]
impl AMM {
    /// Initializes the AMM pool for a specific pair of tokens.
    pub fn initialize(env: Env, admin: Address, token_a: Address, token_b: Address) {
        if env.storage().instance().has(&DataKey::TokenA) {
            panic!("already initialized");
        }

        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);

        // Canonical order: ensures same pool for (A,B) and (B,A)
        if token_a < token_b {
            env.storage().instance().set(&DataKey::TokenA, &token_a);
            env.storage().instance().set(&DataKey::TokenB, &token_b);
        } else {
            env.storage().instance().set(&DataKey::TokenA, &token_b);
            env.storage().instance().set(&DataKey::TokenB, &token_a);
        }

        env.storage().instance().set(&DataKey::ReserveA, &0_i128);
        env.storage().instance().set(&DataKey::ReserveB, &0_i128);
        env.storage().instance().set(&DataKey::TotalShares, &0_i128);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.events().publish(
            (symbol_short!("pool_init"),),
            (admin, Self::read_pool_tokens(&env).0, Self::read_pool_tokens(&env).1),
        );
    }

    /// Pauses this AMM pool. Other AMM pool contract instances remain unaffected.
    ///
    /// Admin-only. Emits a `pause` event carrying the admin and the pool tokens.
    pub fn pause_pool(env: Env, admin: Address) {
        Self::require_admin(&env, &admin);
        env.storage().instance().set(&DataKey::Paused, &true);

        let (token_a, token_b) = Self::read_pool_tokens(&env);
        env.events()
            .publish((symbol_short!("pause"), admin), (token_a, token_b));
    }

    /// Unpauses this AMM pool after maintenance or incident response is complete.
    ///
    /// Admin-only. Emits an `unpause` event carrying the admin and the pool tokens.
    pub fn unpause_pool(env: Env, admin: Address) {
        Self::require_admin(&env, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);

        let (token_a, token_b) = Self::read_pool_tokens(&env);
        env.events()
            .publish((symbol_short!("unpause"), admin), (token_a, token_b));
    }

    /// Deposits liquidity into the pool. Returns the number of LP shares minted.
    ///
    /// # Panics
    /// * `ContractError::PoolPaused` if the pool is paused.
    /// * `ContractError::InvalidAmount` if either amount is not strictly positive.
    pub fn deposit(env: Env, from: Address, amount_a: i128, amount_b: i128) -> i128 {
        from.require_auth();
        Self::check_not_paused(&env);

        if amount_a <= 0 || amount_b <= 0 {
            panic_with_error!(env, ContractError::InvalidAmount);
        }

        let token_a: Address = env
            .storage()
            .instance()
            .get(&DataKey::TokenA)
            .expect("not initialized");
        let token_b: Address = env
            .storage()
            .instance()
            .get(&DataKey::TokenB)
            .expect("not initialized");
        let reserve_a: i128 = env
            .storage()
            .instance()
            .get(&DataKey::ReserveA)
            .unwrap_or(0);
        let reserve_b: i128 = env
            .storage()
            .instance()
            .get(&DataKey::ReserveB)
            .unwrap_or(0);
        let mut total_shares: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalShares)
            .unwrap_or(0);

        // Measure each transfer so fee-on-transfer tokens cannot inflate reserves.
        let contract_address = env.current_contract_address();
        let balance_a_before = token_balance(&env, &token_a, &contract_address);
        let balance_b_before = token_balance(&env, &token_b, &contract_address);
        transfer(
            &env,
            &token_a,
            &from,
            &contract_address,
            amount_a,
        );
        transfer(
            &env,
            &token_b,
            &from,
            &contract_address,
            amount_b,
        );
        let received_a = token_balance(&env, &token_a, &contract_address)
            .checked_sub(balance_a_before)
            .expect("token balance decreased during deposit");
        let received_b = token_balance(&env, &token_b, &contract_address)
            .checked_sub(balance_b_before)
            .expect("token balance decreased during deposit");
        assert!(received_a > 0 && received_b > 0, "no tokens received");

        // Calculate shares from the amounts the pool actually received.
        let shares = if total_shares == 0 {
            let initial_liquidity = sqrt(received_a.checked_mul(received_b).expect("deposit overflow"));
            let minimum_liquidity = 1000;
            if initial_liquidity <= minimum_liquidity {
                panic!("insufficient initial liquidity");
            }
            total_shares = minimum_liquidity;
            initial_liquidity.checked_sub(minimum_liquidity).expect("liquidity underflow")
        } else {
            let shares_a = received_a
                .checked_mul(total_shares)
                .expect("deposit overflow")
                / reserve_a;
            let shares_b = received_b
                .checked_mul(total_shares)
                .expect("deposit overflow")
                / reserve_b;
            if shares_a < shares_b { shares_a } else { shares_b }
        };

        if shares <= 0 {
            panic!("insufficient liquidity provided");
        }

        // Update state
        env.storage().instance().set(
            &DataKey::ReserveA,
            &reserve_a.checked_add(received_a).expect("reserve overflow"),
        );
        env.storage().instance().set(
            &DataKey::ReserveB,
            &reserve_b.checked_add(received_b).expect("reserve overflow"),
        );
        env.storage().instance().set(
            &DataKey::TotalShares,
            &total_shares.checked_add(shares).expect("shares overflow"),
        );

        let old_shares: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Shares(from.clone()))
            .unwrap_or(0);
        env.storage().persistent().set(
            &DataKey::Shares(from.clone()),
            &old_shares.checked_add(shares).expect("shares overflow"),
        );

        // Topic: event name only; from + amounts in data.
        env.events().publish(
            (symbol_short!("deposit"),),
            (from, received_a, received_b, shares),
        );
        shares
    }

    /// Swaps tokens using the constant product formula (x * y = k) with a 0.3% fee.
    ///
    /// `min_amount_out` is the least amount of the output token the caller
    /// will accept. Pass a value derived from an off-chain quote to protect
    /// against price movement and sandwich attacks.
    ///
    /// # Panics
    /// * `ContractError::PoolPaused` if the pool is paused.
    /// * `ContractError::InvalidAmount` if `amount_in` is not strictly positive.
    /// * `ContractError::SlippageExceeded` if the output is below `min_amount_out`.
    pub fn swap(
        env: Env,
        from: Address,
        token_in: Address,
        amount_in: i128,
        min_amount_out: i128,
    ) -> i128 {
        let _guard = ReentrancyGuard::new(&env).expect("ReentrancyGuardError");
        from.require_auth();
        Self::check_not_paused(&env);

        if amount_in <= 0 {
            panic_with_error!(env, ContractError::InvalidAmount);
        }

        let token_a: Address = env
            .storage()
            .instance()
            .get(&DataKey::TokenA)
            .expect("not initialized");
        let token_b: Address = env
            .storage()
            .instance()
            .get(&DataKey::TokenB)
            .expect("not initialized");
        let mut reserve_a: i128 = env.storage().instance().get(&DataKey::ReserveA).unwrap();
        let mut reserve_b: i128 = env.storage().instance().get(&DataKey::ReserveB).unwrap();

        let (reserve_in, reserve_out, token_out) = if token_in == token_a {
            (reserve_a, reserve_b, token_b.clone())
        } else if token_in == token_b {
            (reserve_b, reserve_a, token_a.clone())
        } else {
            panic!("invalid token for pool");
        };

        // Constant product formula with 0.3% fee: dy = (reserve_out * dx * 997) / (reserve_in * 1000 + dx * 997)
        let amount_in_with_fee = amount_in.checked_mul(997).expect("swap overflow");
        let numerator = amount_in_with_fee
            .checked_mul(reserve_out)
            .expect("swap overflow");
        let denominator = reserve_in
            .checked_mul(1000)
            .expect("swap overflow")
            .checked_add(amount_in_with_fee)
            .expect("swap overflow");
        let amount_out = numerator / denominator;

        // Slippage protection: reject before any funds move if the trade
        // would return less than the caller is willing to accept.
        if amount_out < min_amount_out {
            panic_with_error!(env, ContractError::SlippageExceeded);
        }

        // Transfer token_in from user to contract
        transfer(
            &env,
            &token_in,
            &from,
            &env.current_contract_address(),
            amount_in,
        );

        // Update state
        if token_in == token_a {
            reserve_a = reserve_a.checked_add(amount_in).expect("reserve overflow");
            reserve_b = reserve_b
                .checked_sub(amount_out)
                .expect("reserve underflow");
        } else {
            reserve_b = reserve_b.checked_add(amount_in).expect("reserve overflow");
            reserve_a = reserve_a
                .checked_sub(amount_out)
                .expect("reserve underflow");
        }

        env.storage().instance().set(&DataKey::ReserveA, &reserve_a);
        env.storage().instance().set(&DataKey::ReserveB, &reserve_b);

        // Transfer token_out from contract to user
        transfer(
            &env,
            &token_out,
            &env.current_contract_address(),
            &from,
            amount_out,
        );

        // Topic: event name only; from + tokens + amounts in data.
        // `token_in` and `token_out` are both included: without them an
        // indexer cannot tell which direction a swap went in a two-token pool.
        env.events().publish(
            (symbol_short!("swap"),),
            (from, token_in, token_out, amount_in, amount_out),
        );
        amount_out
    }

    /// Withdraws liquidity from the pool.
    ///
    /// # Panics
    /// * `ContractError::PoolPaused` if the pool is paused.
    /// * `ContractError::InsufficientShares` if `shares` is zero or exceeds the
    ///   caller's balance.
    pub fn withdraw(env: Env, from: Address, shares: i128) -> (i128, i128) {
        let _guard = ReentrancyGuard::new(&env).expect("ReentrancyGuardError");
        from.require_auth();
        Self::check_not_paused(&env);

        let token_a: Address = env
            .storage()
            .instance()
            .get(&DataKey::TokenA)
            .expect("not initialized");
        let token_b: Address = env
            .storage()
            .instance()
            .get(&DataKey::TokenB)
            .expect("not initialized");
        let reserve_a: i128 = env.storage().instance().get(&DataKey::ReserveA).unwrap();
        let reserve_b: i128 = env.storage().instance().get(&DataKey::ReserveB).unwrap();
        let total_shares: i128 = env.storage().instance().get(&DataKey::TotalShares).unwrap();

        let user_shares: i128 = env
            .storage()
            .persistent()
            .get(&DataKey::Shares(from.clone()))
            .unwrap_or(0);
        // Guard against zero-share withdrawals and underflow: both `shares == 0`
        // and `user_shares < shares` are rejected with a typed contract error so
        // callers can distinguish this case from a generic panic.
        if shares <= 0 || user_shares < shares {
            panic_with_error!(env, ContractError::InsufficientShares);
        }

        let amount_a = shares.checked_mul(reserve_a).expect("withdraw overflow") / total_shares;
        let amount_b = shares.checked_mul(reserve_b).expect("withdraw overflow") / total_shares;

        // Update state
        env.storage().instance().set(
            &DataKey::ReserveA,
            &reserve_a.checked_sub(amount_a).expect("reserve underflow"),
        );
        env.storage().instance().set(
            &DataKey::ReserveB,
            &reserve_b.checked_sub(amount_b).expect("reserve underflow"),
        );
        env.storage().instance().set(
            &DataKey::TotalShares,
            &total_shares.checked_sub(shares).expect("shares underflow"),
        );
        env.storage().persistent().set(
            &DataKey::Shares(from.clone()),
            &user_shares.checked_sub(shares).expect("shares underflow"),
        );

        // Transfer tokens back to user
        transfer(
            &env,
            &token_a,
            &env.current_contract_address(),
            &from,
            amount_a,
        );
        transfer(
            &env,
            &token_b,
            &env.current_contract_address(),
            &from,
            amount_b,
        );

        // Topic: event name only; from + amounts in data.
        env.events().publish(
            (symbol_short!("withdraw"),),
            (from, amount_a, amount_b, shares),
        );
        (amount_a, amount_b)
    }

    pub fn get_reserves(env: Env) -> (i128, i128) {
        (
            env.storage()
                .instance()
                .get(&DataKey::ReserveA)
                .unwrap_or(0),
            env.storage()
                .instance()
                .get(&DataKey::ReserveB)
                .unwrap_or(0),
        )
    }

    pub fn get_shares(env: Env, user: Address) -> i128 {
        env.storage()
            .persistent()
            .get(&DataKey::Shares(user))
            .unwrap_or(0)
    }

    pub fn get_total_shares(env: Env) -> i128 {
        env.storage()
            .instance()
            .get(&DataKey::TotalShares)
            .unwrap_or(0)
    }

    /// Returns the geometric mean NAV per LP share.
    ///
    /// The price is defined as:
    ///   get_share_price = sqrt(reserve_a * reserve_b) / total_shares
    ///
    /// This gives a manipulation-resistant value suitable for collateral
    /// calculations because it is the geometric mean of the two reserves, not
    /// a simple arithmetic average that can be skewed by a single-sided deposit.
    ///
    /// Panics if the pool has no shares outstanding (pool not yet seeded).
    pub fn get_share_price(env: Env) -> u128 {
        let reserve_a: i128 = env
            .storage()
            .instance()
            .get(&DataKey::ReserveA)
            .unwrap_or(0);
        let reserve_b: i128 = env
            .storage()
            .instance()
            .get(&DataKey::ReserveB)
            .unwrap_or(0);
        let total_shares: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalShares)
            .unwrap_or(0);

        assert!(total_shares > 0, "no shares outstanding");
        assert!(reserve_a >= 0 && reserve_b >= 0, "invalid reserves");

        // geometric_mean = sqrt(reserve_a * reserve_b)
        let product = reserve_a
            .checked_mul(reserve_b)
            .expect("reserve product overflow");
        let geometric_mean = sqrt(product);

        // price per share = geometric_mean / total_shares
        // Multiply by a precision factor (1e7) to retain sub-unit resolution.
        let precision: i128 = 10_000_000;
        let numerator = geometric_mean
            .checked_mul(precision)
            .expect("share price overflow");

        (numerator / total_shares) as u128
    }

    /// Returns the administrator authorized to pause and unpause this pool.
    pub fn get_admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized")
    }

    /// Returns whether this specific AMM pool is paused.
    pub fn is_paused(env: Env) -> bool {
        Self::read_paused(&env)
    }

    fn require_admin(env: &Env, admin: &Address) {
        admin.require_auth();
        let stored_admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("not initialized");
        if admin != &stored_admin {
            panic_with_error!(env, ContractError::Unauthorized);
        }
    }

    fn check_not_paused(env: &Env) {
        if Self::read_paused(env) {
            panic_with_error!(env, ContractError::PoolPaused);
        }
    }

    fn read_paused(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    fn read_pool_tokens(env: &Env) -> (Address, Address) {
        let token_a: Address = env
            .storage()
            .instance()
            .get(&DataKey::TokenA)
            .expect("not initialized");
        let token_b: Address = env
            .storage()
            .instance()
            .get(&DataKey::TokenB)
            .expect("not initialized");
        (token_a, token_b)
    }
}

/// Helper function to perform cross-contract token transfers.
fn transfer(env: &Env, token: &Address, from: &Address, to: &Address, amount: i128) {
    env.invoke_contract::<()>(
        token,
        &symbol_short!("transfer"),
        (from.clone(), to.clone(), amount).into_val(env),
    );
}

fn token_balance(env: &Env, token: &Address, account: &Address) -> i128 {
    env.invoke_contract::<i128>(
        token,
        &symbol_short!("balance"),
        (account.clone(),).into_val(env),
    )
}

/// Babylonian method for integer square root.
fn sqrt(y: i128) -> i128 {
    if y > 3 {
        let mut z = y;
        let mut x = y / 2 + 1;
        while x < z {
            z = x;
            x = (y / x + x) / 2;
        }
        z
    } else if y != 0 {
        1
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    extern crate std;
    use super::*;
    use crate::reentrancy_guard::ReentrancyGuardError;
    use soroban_sdk::{testutils::Address as _, testutils::Events, vec as svec};

    fn setup() -> (Env, AMMClient<'static>, Address, Address, Address) {
        let env = Env::default();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let token_a = Address::generate(&env);
        let token_b = Address::generate(&env);

        let contract_id = env.register(AMM, ());
        let client = AMMClient::new(&env, &contract_id);

        client.initialize(&admin, &token_a, &token_b);
        (env, client, admin, token_a, token_b)
    }

    #[test]
    fn test_initialization() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let contract_id = env.register(AMM, ());
        let client = AMMClient::new(&env, &contract_id);
        client.initialize(&admin, &Address::generate(&env), &Address::generate(&env));
        assert_eq!(
            env.events().all().filter_by_contract(&contract_id).events().len(),
            1,
            "initialization emits one pool event"
        );

        let (r_a, r_b) = client.get_reserves();
        assert_eq!(r_a, 0);
        assert_eq!(r_b, 0);
        assert_eq!(client.get_admin(), admin);
        assert!(!client.is_paused());

    }

    #[test]
    fn test_admin_can_pause_and_unpause_pool() {
        let (_env, client, admin, _token_a, _token_b) = setup();

        client.pause_pool(&admin);
        assert!(client.is_paused());

        client.unpause_pool(&admin);
        assert!(!client.is_paused());
    }

    #[test]
    fn test_pause_and_unpause_emit_events() {
        let (env, client, admin, token_a, token_b) = setup();
        let contract_id = client.address.clone();

        client.pause_pool(&admin);
        let pause_events = env.events().all().filter_by_contract(&contract_id);
        assert_eq!(
            pause_events,
            svec![
                &env,
                (
                    contract_id.clone(),
                    svec![&env, symbol_short!("pause").into_val(&env)],
                    (admin.clone(), token_a.clone(), token_b.clone()).into_val(&env),
                )
            ]
        );

        client.unpause_pool(&admin);
        let unpause_events = env.events().all().filter_by_contract(&contract_id);
        assert_eq!(
            unpause_events,
            svec![
                &env,
                (
                    contract_id.clone(),
                    svec![&env, symbol_short!("unpause").into_val(&env)],
                    (admin.clone(), token_a, token_b).into_val(&env),
                )
            ]
        );
    }

    #[test]
    fn test_non_admin_cannot_pause_pool() {
        let (env, client, _admin, _token_a, _token_b) = setup();
        let non_admin = Address::generate(&env);

        assert_eq!(
            client.try_pause_pool(&non_admin),
            Err(Ok(ContractError::Unauthorized.into()))
        );
        assert!(!client.is_paused());
    }

    #[test]
    fn test_non_admin_cannot_unpause_pool() {
        let (env, client, admin, _token_a, _token_b) = setup();
        let non_admin = Address::generate(&env);

        client.pause_pool(&admin);
        assert_eq!(
            client.try_unpause_pool(&non_admin),
            Err(Ok(ContractError::Unauthorized.into()))
        );
        assert!(client.is_paused());
    }

    #[test]
    fn test_pausing_one_pool_does_not_pause_other_pool() {
        let env = Env::default();
        env.mock_all_auths();

        let admin_a = Address::generate(&env);
        let admin_b = Address::generate(&env);
        let token_a = Address::generate(&env);
        let token_b = Address::generate(&env);
        let token_c = Address::generate(&env);
        let token_d = Address::generate(&env);

        let pool_a_id = env.register(AMM, ());
        let pool_b_id = env.register(AMM, ());
        let pool_a = AMMClient::new(&env, &pool_a_id);
        let pool_b = AMMClient::new(&env, &pool_b_id);

        pool_a.initialize(&admin_a, &token_a, &token_b);
        pool_b.initialize(&admin_b, &token_c, &token_d);

        pool_a.pause_pool(&admin_a);

        assert!(pool_a.is_paused());
        assert!(!pool_b.is_paused());
    }

    #[test]
    fn test_deposit_rejects_when_pool_is_paused() {
        let (env, client, admin, _token_a, _token_b) = setup();
        let user = Address::generate(&env);

        client.pause_pool(&admin);
        assert_eq!(
            client.try_deposit(&user, &100, &100),
            Err(Ok(ContractError::PoolPaused.into()))
        );
    }

    #[contracttype]
    enum FeeTokenKey {
        Balance(Address),
    }

    #[contract]
    struct FeeOnTransferToken;

    #[contractimpl]
    impl FeeOnTransferToken {
        pub fn mint(env: Env, account: Address, amount: i128) {
            let balance: i128 = env
                .storage()
                .persistent()
                .get(&FeeTokenKey::Balance(account.clone()))
                .unwrap_or(0);
            env.storage()
                .persistent()
                .set(&FeeTokenKey::Balance(account), &(balance + amount));
        }

        pub fn balance(env: Env, account: Address) -> i128 {
            env.storage()
                .persistent()
                .get(&FeeTokenKey::Balance(account))
                .unwrap_or(0)
        }

        pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
            let from_key = FeeTokenKey::Balance(from.clone());
            let to_key = FeeTokenKey::Balance(to.clone());
            let from_balance: i128 = env.storage().persistent().get(&from_key).unwrap_or(0);
            let to_balance: i128 = env.storage().persistent().get(&to_key).unwrap_or(0);
            let received = amount * 99 / 100;
            env.storage()
                .persistent()
                .set(&from_key, &(from_balance - amount));
            env.storage()
                .persistent()
                .set(&to_key, &(to_balance + received));
        }
    }

    #[test]
    fn test_deposit_uses_received_amount_for_fee_on_transfer_tokens() {
        let env = Env::default();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let user = Address::generate(&env);
        let token_a = env.register(FeeOnTransferToken, ());
        let token_b = env.register(FeeOnTransferToken, ());
        let contract_id = env.register(AMM, ());
        let client = AMMClient::new(&env, &contract_id);
        client.initialize(&admin, &token_a, &token_b);
        FeeOnTransferTokenClient::new(&env, &token_a).mint(&user, &100_000);
        FeeOnTransferTokenClient::new(&env, &token_b).mint(&user, &100_000);

        let shares = client.deposit(&user, &100_000, &100_000);

        assert_eq!(client.get_reserves(), (99_000, 99_000));
        assert_eq!(shares, 98_000);
        assert_eq!(client.get_total_shares(), 99_000);
        assert_eq!(
            FeeOnTransferTokenClient::new(&env, &token_a).balance(&contract_id),
            99_000
        );
        assert_eq!(
            FeeOnTransferTokenClient::new(&env, &token_b).balance(&contract_id),
            99_000
        );
    }

    #[test]
    fn test_swap_rejects_when_pool_is_paused() {
        let (env, client, admin, token_a, _token_b) = setup();
        let user = Address::generate(&env);

        client.pause_pool(&admin);
        assert_eq!(
            client.try_swap(&user, &token_a, &100, &1),
            Err(Ok(ContractError::PoolPaused.into()))
        );
    }

    #[test]
    fn test_withdraw_rejects_when_pool_is_paused() {
        let (env, client, admin, _token_a, _token_b) = setup();
        let user = Address::generate(&env);

        client.pause_pool(&admin);
        assert_eq!(
            client.try_withdraw(&user, &1),
            Err(Ok(ContractError::PoolPaused.into()))
        );
    }

    #[test]
    fn test_operations_resume_after_unpause() {
        let env = Env::default();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let user = Address::generate(&env);
        let token_a = env.register(FeeOnTransferToken, ());
        let token_b = env.register(FeeOnTransferToken, ());
        let contract_id = env.register(AMM, ());
        let client = AMMClient::new(&env, &contract_id);
        client.initialize(&admin, &token_a, &token_b);
        FeeOnTransferTokenClient::new(&env, &token_a).mint(&user, &100_000);
        FeeOnTransferTokenClient::new(&env, &token_b).mint(&user, &100_000);

        client.pause_pool(&admin);
        assert_eq!(
            client.try_deposit(&user, &100_000, &100_000),
            Err(Ok(ContractError::PoolPaused.into()))
        );

        client.unpause_pool(&admin);
        let shares = client.deposit(&user, &100_000, &100_000);
        assert!(shares > 0);
    }

    #[test]
    fn test_zero_and_negative_amounts_rejected() {
        let (env, client, _admin, token_a, _token_b) = setup();
        let user = Address::generate(&env);

        assert_eq!(
            client.try_deposit(&user, &0, &100),
            Err(Ok(ContractError::InvalidAmount.into()))
        );
        assert_eq!(
            client.try_deposit(&user, &-1, &100),
            Err(Ok(ContractError::InvalidAmount.into()))
        );
        assert_eq!(
            client.try_swap(&user, &token_a, &0, &0),
            Err(Ok(ContractError::InvalidAmount.into()))
        );
        assert_eq!(
            client.try_swap(&user, &token_a, &-5, &0),
            Err(Ok(ContractError::InvalidAmount.into()))
        );
    }

    #[contract]
    pub struct MockTokenContract;

    #[contractimpl]
    impl MockTokenContract {
        pub fn transfer(_env: Env, _from: Address, _to: Address, _amount: i128) {}
    }

    #[contract]
    pub struct ReentrantTokenContract;

    #[contractimpl]
    impl ReentrantTokenContract {
        pub fn transfer(env: Env, _from: Address, _to: Address, _amount: i128) {
            let amm_id: Address = env.storage().instance().get(&symbol_short!("AMM")).unwrap();
            let client = AMMClient::new(&env, &amm_id);
            let user: Address = env
                .storage()
                .instance()
                .get(&symbol_short!("USER"))
                .unwrap();
            let token_in: Address = env
                .storage()
                .instance()
                .get(&symbol_short!("TOKEN"))
                .unwrap();
            client.swap(&user, &token_in, &50, &1);
        }
    }

    #[test]
    fn test_reentrancy_guard_direct_acquisition() {
        let env = Env::default();
        let contract_id = env.register(AMM, ());
        env.as_contract(&contract_id, || {
            let _guard1 = ReentrancyGuard::new(&env).unwrap();
            let guard2_res = ReentrancyGuard::new(&env);
            assert!(matches!(
                guard2_res,
                Err(ReentrancyGuardError::ReentrantCall)
            ));
        });
    }

    #[test]
    #[should_panic(expected = "ReentrancyGuardError")]
    fn test_recursive_swap_invocations_fail_with_reentrancy_guard_error() {
        let env = Env::default();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let user = Address::generate(&env);
        let mock_token_id = env.register(MockTokenContract, ());

        let contract_id = env.register(AMM, ());
        let client = AMMClient::new(&env, &contract_id);

        client.initialize(&admin, &mock_token_id, &mock_token_id);

        env.as_contract(&contract_id, || {
            env.storage().instance().set(&DataKey::ReserveA, &1000_i128);
            env.storage().instance().set(&DataKey::ReserveB, &1000_i128);

            let _guard = ReentrancyGuard::new(&env).unwrap();
            AMM::swap(env.clone(), user.clone(), mock_token_id.clone(), 100, 1);
        });
    }

    #[test]
    #[should_panic(expected = "ReentrancyGuardError")]
    fn test_recursive_withdraw_invocations_fail_with_reentrancy_guard_error() {
        let env = Env::default();
        env.mock_all_auths();

        let admin = Address::generate(&env);
        let user = Address::generate(&env);
        let mock_token_id = env.register(MockTokenContract, ());

        let contract_id = env.register(AMM, ());
        let client = AMMClient::new(&env, &contract_id);

        client.initialize(&admin, &mock_token_id, &mock_token_id);

        env.as_contract(&contract_id, || {
            env.storage().instance().set(&DataKey::ReserveA, &1000_i128);
            env.storage().instance().set(&DataKey::ReserveB, &1000_i128);
            env.storage()
                .instance()
                .set(&DataKey::TotalShares, &1000_i128);
            env.storage()
                .persistent()
                .set(&DataKey::Shares(user.clone()), &500_i128);

            let _guard = ReentrancyGuard::new(&env).unwrap();
            AMM::withdraw(env.clone(), user.clone(), 100);
        });
    }

    // -----------------------------------------------------------------------
    // Slippage protection tests
    // -----------------------------------------------------------------------

    /// Helper: MockToken that