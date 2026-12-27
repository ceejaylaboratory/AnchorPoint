#![no_std]
//! Oracle Medianizer with Outlier Detection
//!
//! This contract aggregates data from multiple price feeds to provide robust
//! oracle prices. It implements:
//! - Median calculation to mitigate malicious feeds
//! - Outlier rejection (discarding values > 2 standard deviations)
//! - Heartbeat and deviation threshold triggers for updates
//!
//! Security Features:
//! - Filters out malicious or erroneous price feeds
//! - Requires minimum number of sources for reliability
//! - Time-based and deviation-based update triggers

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, Env, Vec,
};

/// Errors returned when oracle data cannot be consumed.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
pub enum Error {
    /// The contract has not been initialized, so no quorum or scale is known.
    NotInitialized = 1,
    /// The submitting address is not an authorized oracle source.
    UnauthorizedOracle = 2,
    /// A zero or negative quote is never valid and would poison the median.
    NonPositivePrice = 3,
    /// The submitted quote uses a different decimal scale than the aggregator.
    DecimalsMismatch = 4,
    /// Fewer sources were supplied than the configured quorum requires.
    MinSourcesNotMet = 5,
    /// After filtering unauthorized, duplicate and stale sources, too few valid
    /// quotes remain to compute a trustworthy median.
    InsufficientValidFeeds = 6,
    /// No median price has been stored for the asset yet.
    NoMedianPrice = 7,
    /// The stored median is older than the configured staleness threshold.
    StaleMedian = 8,
}

/// Default decimal scale of accepted quotes (1e8, matching Chainlink-style feeds).
const DEFAULT_DECIMALS: u32 = 8;
/// Maximum accepted decimal scale; beyond this a quote no longer fits i128 safely.
const MAX_DECIMALS: u32 = 18;
/// How long a submitted feed may be used before it must be refreshed.
const DEFAULT_MAX_STALENESS_SECONDS: u64 = 3_600;

/// Price feed data from an oracle source
#[contracttype]
#[derive(Clone, Debug)]
pub struct PriceFeed {
    /// Oracle source address
    pub source: Address,
    /// Asset being priced
    pub asset: Address,
    /// Price value (scaled by 1e8 for precision)
    pub price: i128,
    /// Timestamp of the price
    pub timestamp: u64,
}

/// Storage keys for oracle medianizer
#[contracttype]
pub enum DataKey {
    /// Admin address
    Admin,
    /// List of authorized oracle sources
    OracleSource(Address),
    /// Whether an oracle source is authorized
    IsOracleSource(Address),
    /// Number of oracle sources
    OracleCount,
    /// Price data for an asset from a specific source
    PriceData(Address, Address), // (asset, source)
    /// Median price for an asset
    MedianPrice(Address),
    /// Last update timestamp for an asset
    LastUpdate(Address),
    /// Heartbeat interval for an asset (in seconds)
    Heartbeat(Address),
    /// Deviation threshold (in basis points, e.g., 100 = 1%)
    DeviationThreshold(Address),
    /// Minimum number of sources required
    MinSources,
    /// Decimal scale all accepted quotes must use
    Decimals,
    /// How many seconds a submitted feed stays usable
    MaxStaleness,
}

#[contract]
pub struct OracleMedianizer;

#[allow(deprecated)]
#[contractimpl]
impl OracleMedianizer {
    /// Initialize the oracle medianizer
    ///
    /// # Arguments
    /// * `env` - The environment
    /// * `admin` - Admin address
    /// * `min_sources` - Minimum number of oracle sources required (quorum); must
    ///   be at least 1 so a single bad feed can never be the whole answer set
    ///   unchecked
    ///
    /// The quote scale defaults to 1e8 and feeds stay usable for one hour unless
    /// the admin tightens them.
    pub fn initialize(env: Env, admin: Address, min_sources: u32) {
        if env.storage().instance().has(&DataKey::Admin) {
            panic!("already initialized");
        }
        admin.require_auth();

        assert!(min_sources > 0, "min_sources must be positive");

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::OracleCount, &0u32);
        env.storage()
            .instance()
            .set(&DataKey::MinSources, &min_sources);
        env.storage()
            .instance()
            .set(&DataKey::Decimals, &DEFAULT_DECIMALS);
        env.storage()
            .instance()
            .set(&DataKey::MaxStaleness, &DEFAULT_MAX_STALENESS_SECONDS);
        env.events()
            .publish((symbol_short!("orcl_init"),), (admin, min_sources));
    }

    /// Set the decimal scale every submitted quote must be expressed in.
    /// Restricted to the admin so consumers can rely on one constant scale.
    pub fn set_decimals(env: Env, caller: Address, decimals: u32) {
        caller.require_auth();
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        assert!(caller == admin, "only admin can set decimals");
        assert!(
            decimals > 0 && decimals <= MAX_DECIMALS,
            "decimals must be between 1 and 18"
        );

        env.storage().instance().set(&DataKey::Decimals, &decimals);
        env.events()
            .publish((symbol_short!("dec_set"),), (caller, decimals));
    }

    /// Set how long a submitted feed may be used before it is dropped from the
    /// median. Restricted to the admin.
    pub fn set_max_staleness(env: Env, caller: Address, max_staleness_seconds: u64) {
        caller.require_auth();
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        assert!(caller == admin, "only admin can set max staleness");
        assert!(
            max_staleness_seconds > 0,
            "max staleness must be positive"
        );

        env.storage()
            .instance()
            .set(&DataKey::MaxStaleness, &max_staleness_seconds);
        env.events()
            .publish((symbol_short!("stl_set"),), (caller, max_staleness_seconds));
    }

    /// Decimal scale accepted by [`OracleMedianizer::submit_price`].
    pub fn get_decimals(env: Env) -> u32 {
        Self::current_decimals(&env)
    }

    /// Seconds a submitted feed stays usable in the median.
    pub fn get_max_staleness(env: Env) -> u64 {
        Self::current_max_staleness(&env)
    }

    fn current_decimals(env: &Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::Decimals)
            .unwrap_or(DEFAULT_DECIMALS)
    }

    fn current_max_staleness(env: &Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::MaxStaleness)
            .unwrap_or(DEFAULT_MAX_STALENESS_SECONDS)
    }

    /// Add an authorized oracle source
    ///
    /// # Arguments
    /// * `env` - The environment
    /// * `caller` - Admin address
    /// * `oracle` - Oracle source address to add
    pub fn add_oracle_source(env: Env, caller: Address, oracle: Address) {
        caller.require_auth();

        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");

        assert!(caller == admin, "only admin can add oracle sources");

        let is_source: bool = env
            .storage()
            .instance()
            .get(&DataKey::IsOracleSource(oracle.clone()))
            .unwrap_or(false);

        assert!(!is_source, "oracle source already exists");

        env.storage()
            .instance()
            .set(&DataKey::IsOracleSource(oracle.clone()), &true);
        env.storage()
            .instance()
            .set(&DataKey::OracleSource(oracle.clone()), &oracle);

        let count: u32 = env
            .storage()
            .instance()
            .get(&DataKey::OracleCount)
            .unwrap_or(0);

        env.storage().instance().set(
            &DataKey::OracleCount,
            &count.checked_add(1).expect("oracle count overflow"),
        );

        // Topic: event name + oracle Address (needed for indexing source changes).
        env.events().publish(
            (symbol_short!("orcl_add"),),
            (oracle.clone(), oracle.clone()),
        );
        env.events()
            .publish((symbol_short!("oracle"), oracle), symbol_short!("added"));
    }

    /// Remove an oracle source
    ///
    /// # Arguments
    /// * `env` - The environment
    /// * `caller` - Admin address
    /// * `oracle` - Oracle source address to remove
    pub fn remove_oracle_source(env: Env, caller: Address, oracle: Address) {
        caller.require_auth();

        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");

        assert!(caller == admin, "only admin can remove oracle sources");

        env.storage()
            .instance()
            .remove(&DataKey::IsOracleSource(oracle.clone()));
        env.storage()
            .instance()
            .remove(&DataKey::OracleSource(oracle.clone()));

        let count: u32 = env
            .storage()
            .instance()
            .get(&DataKey::OracleCount)
            .unwrap_or(0);

        if count > 0 {
            env.storage()
                .instance()
                .set(&DataKey::OracleCount, &(count - 1));
        }

        // Topic: event name only; oracle Address in data.
        env.events()
            .publish((symbol_short!("orcl_rm"),), oracle.clone());
        env.events()
            .publish((symbol_short!("oracle"), oracle), symbol_short!("removed"));
    }

    /// Set heartbeat interval for an asset
    /// The heartbeat triggers an update if the time since last update exceeds this interval
    ///
    /// # Arguments
    /// * `env` - The environment
    /// * `caller` - Admin address
    /// * `asset` - Asset address
    /// * `heartbeat_seconds` - Heartbeat interval in seconds
    pub fn set_heartbeat(env: Env, caller: Address, asset: Address, heartbeat_seconds: u64) {
        caller.require_auth();

        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");

        assert!(caller == admin, "only admin can set heartbeat");

        env.storage()
            .instance()
            .set(&DataKey::Heartbeat(asset.clone()), &heartbeat_seconds);
        env.events().publish(
            (symbol_short!("heartbeat"), asset),
            (caller, heartbeat_seconds),
        );
    }

    /// Set deviation threshold for an asset
    /// An update is triggered if the new price deviates from the median by more than this threshold
    ///
    /// # Arguments
    /// * `env` - The environment
    /// * `caller` - Admin address
    /// * `asset` - Asset address
    /// * `threshold_bps` - Deviation threshold in basis points (1 bp = 0.01%)
    pub fn set_deviation_threshold(env: Env, caller: Address, asset: Address, threshold_bps: u32) {
        caller.require_auth();

        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");

        assert!(caller == admin, "only admin can set deviation threshold");

        env.storage()
            .instance()
            .set(&DataKey::DeviationThreshold(asset.clone()), &threshold_bps);
        env.events().publish(
            (symbol_short!("dev_set"), asset),
            (caller, threshold_bps),
        );
    }

    /// Submit a price update from an oracle source
    ///
    /// # Arguments
    /// * `env` - The environment
    /// * `oracle` - Oracle source address
    /// * `asset` - Asset address
    /// * `price` - Price value scaled by `decimals`
    /// * `decimals` - Decimal scale the quote is expressed in
    ///
    /// A quote whose scale differs from the configured one is rejected: mixing a
    /// whole-unit quote with 1e8-scaled quotes is indistinguishable from a real
    /// price move once the values are averaged, so a mis-scaled feed would move
    /// the median by orders of magnitude.
    pub fn submit_price(
        env: Env,
        oracle: Address,
        asset: Address,
        price: i128,
        decimals: u32,
    ) -> Result<(), Error> {
        oracle.require_auth();

        let is_authorized: bool = env
            .storage()
            .instance()
            .get(&DataKey::IsOracleSource(oracle.clone()))
            .unwrap_or(false);

        if !is_authorized {
            return Err(Error::UnauthorizedOracle);
        }
        if price <= 0 {
            return Err(Error::NonPositivePrice);
        }
        if decimals != Self::current_decimals(&env) {
            return Err(Error::DecimalsMismatch);
        }

        let current_time = env.ledger().timestamp();

        let feed = PriceFeed {
            source: oracle.clone(),
            asset: asset.clone(),
            price,
            timestamp: current_time,
        };

        env.storage()
            .instance()
            .set(&DataKey::PriceData(asset.clone(), oracle.clone()), &feed);

        // Topic: event name only; asset + oracle + price in data.
        env.events().publish(
            (symbol_short!("submit"),),
            (oracle.clone(), asset.clone(), price, current_time),
        );
        env.events()
            .publish((symbol_short!("submit"), asset, oracle), price);

        Ok(())
    }

    /// Calculate and store the median price for an asset with outlier detection
    ///
    /// Collects price inputs from N registered oracle sources, sorts the prices array,
    /// removes extreme min/max outliers if N >= 5, and calculates the median value.
    /// This simple outlier exclusion protects against single-oracle manipulation attacks.
    ///
    /// A quote only counts toward quorum when its source is currently authorized,
    /// appears once in `sources`, and was submitted within the staleness window.
    /// Without those filters a caller could reach `min_sources` by repeating one
    /// address, by using a revoked feed, or by aggregating an arbitrarily old price.
    ///
    /// # Arguments
    /// * `env` - The environment
    /// * `asset` - Asset address
    /// * `sources` - List of oracle sources to include
    ///
    /// # Returns
    /// The calculated median price
    pub fn calculate_median(
        env: Env,
        asset: Address,
        sources: Vec<Address>,
    ) -> Result<i128, Error> {
        let min_sources: u32 = env
            .storage()
            .instance()
            .get(&DataKey::MinSources)
            .ok_or(Error::NotInitialized)?;

        if sources.len() < min_sources {
            return Err(Error::MinSourcesNotMet);
        }

        let now = env.ledger().timestamp();
        let max_staleness: u64 = Self::current_max_staleness(&env);

        // Collect all valid prices
        let mut prices: Vec<i128> = Vec::new(&env);
        let mut counted: Vec<Address> = Vec::new(&env);

        for source in sources.iter() {
            if counted.iter().any(|seen| seen == source) {
                continue;
            }

            let is_authorized: bool = env
                .storage()
                .instance()
                .get(&DataKey::IsOracleSource(source.clone()))
                .unwrap_or(false);
            if !is_authorized {
                continue;
            }

            let feed: PriceFeed = match env
                .storage()
                .instance()
                .get::<_, PriceFeed>(&DataKey::PriceData(asset.clone(), source.clone()))
            {
                Some(feed) => feed,
                None => continue,
            };

            if feed.price <= 0 || feed.timestamp > now {
                continue;
            }
            if now.saturating_sub(feed.timestamp) > max_staleness {
                continue;
            }

            counted.push_back(source);
            prices.push_back(feed.price);
        }

        if prices.len() < min_sources {
            return Err(Error::InsufficientValidFeeds);
        }

        // Sort prices in ascending order
        prices = Self::sort_prices(&env, prices);

        // Remove extreme min/max outliers if N >= 5
        let n = prices.len();
        let filtered_prices = if n >= 5 {
            // Remove the minimum (first) and maximum (last) values
            let mut filtered: Vec<i128> = Vec::new(&env);
            for i in 1..(n - 1) {
                filtered.push_back(prices.get_unchecked(i));
            }
            filtered
        } else {
            // No outlier removal for N < 5
            prices
        };

        // Calculate median
        let len = filtered_prices.len();
        let median = if len.is_multiple_of(2) {
            // Even number: average of two middle values
            let mid1 = filtered_prices.get_unchecked(len / 2 - 1);
            let mid2 = filtered_prices.get_unchecked(len / 2);
            (mid1.checked_add(mid2).expect("median overflow")) / 2
        } else {
            // Odd number: middle value
            filtered_prices.get_unchecked(len / 2)
        };

        // Check if update should be triggered
        let should_update = Self::should_update_price(&env, asset.clone(), median);

        if should_update {
            // Store median price
            env.storage()
                .instance()
                .set(&DataKey::MedianPrice(asset.clone()), &median);
            env.storage().instance().set(
                &DataKey::LastUpdate(asset.clone()),
                &env.ledger().timestamp(),
            );

            // Topic: event name only; asset + median in data.
            env.events().publish(
                (symbol_short!("amm"), symbol_short!("median")),
                (asset, median),
            );
        }

        Ok(median)
    }

    /// Get the current median price for an asset
    ///
    /// # Arguments
    /// * `env` - The environment
    /// * `asset` - Asset address
    ///
    /// # Returns
    /// Median price, or [`Error::NoMedianPrice`] when nothing has been aggregated
    /// and [`Error::StaleMedian`] when the stored value is older than the
    /// configured staleness window.
    pub fn get_median_price(env: Env, asset: Address) -> Result<i128, Error> {
        let median: i128 = env
            .storage()
            .instance()
            .get(&DataKey::MedianPrice(asset.clone()))
            .ok_or(Error::NoMedianPrice)?;

        let now = env.ledger().timestamp();
        let last_update: u64 = env
            .storage()
            .instance()
            .get(&DataKey::LastUpdate(asset))
            .unwrap_or(0);

        if now.saturating_sub(last_update) > Self::current_max_staleness(&env) {
            return Err(Error::StaleMedian);
        }

        Ok(median)
    }

    /// Get the last update timestamp for an asset
    ///
    /// # Arguments
    /// * `env` - The environment
    /// * `asset` - Asset address
    ///
    /// # Returns
    /// Last update timestamp
    pub fn get_last_update(env: Env, asset: Address) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::LastUpdate(asset))
            .unwrap_or(0)
    }

    /// Check if price update should be triggered based on heartbeat or deviation
    ///
    /// # Arguments
    /// * `env` - The environment
    /// * `asset` - Asset address
    /// * `new_price` - New price to check
    ///
    /// # Returns
    /// True if update should be triggered
    fn should_update_price(env: &Env, asset: Address, new_price: i128) -> bool {
        let current_time = env.ledger().timestamp();

        // Check heartbeat trigger
        if let Some(heartbeat) = env
            .storage()
            .instance()
            .get::<_, u64>(&DataKey::Heartbeat(asset.clone()))
        {
            let last_update: u64 = env
                .storage()
                .instance()
                .get(&DataKey::LastUpdate(asset.clone()))
                .unwrap_or(0);

            if current_time
                > last_update
                    .checked_add(heartbeat)
                    .expect("heartbeat overflow")
            {
                return true; // Heartbeat exceeded
            }
        }

        // Check deviation trigger
        if let Some(deviation_threshold_bps) = env
            .storage()
            .instance()
            .get::<_, u32>(&DataKey::DeviationThreshold(asset.clone()))
        {
            if let Some(old_price) = env
                .storage()
                .instance()
                .get::<_, i128>(&DataKey::MedianPrice(asset.clone()))
            {
                if old_price > 0 {
                    let deviation = if new_price > old_price {
                        new_price - old_price
                    } else {
                        old_price - new_price
                    };

                    let deviation_bps =
                        deviation.checked_mul(10000).expect("deviation overflow") / old_price;

                    if deviation_bps >= deviation_threshold_bps as i128 {
                        return true; // Deviation threshold exceeded
                    }
                }
            }
        }

        // If no previous price, always update
        !env.storage().instance().has(&DataKey::MedianPrice(asset))
    }

    /// Sort prices in ascending order (bubble sort for simplicity)
    ///
    /// # Arguments
    /// * `env` - The environment
    /// * `prices` - Vector of prices to sort
    ///
    /// # Returns
    /// Sorted vector of prices
    fn sort_prices(_env: &Env, prices: Vec<i128>) -> Vec<i128> {
        let mut sorted = prices.clone();
        let len = sorted.len();

        for i in 0..len {
            for j in 0..(len - i - 1) {
                if sorted.get_unchecked(j) > sorted.get_unchecked(j + 1) {
                    let temp = sorted.get_unchecked(j);
                    sorted.set(j, sorted.get_unchecked(j + 1));
                    sorted.set(j + 1, temp);
                }
            }
        }

        sorted
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::{testutils::Address as _, Ledger};

    /// Scale configured by `initialize`; matches the 1e8 convention on `PriceFeed`.
    const DECIMALS: u32 = 8;

    fn setup() -> (Env, OracleMedianizerClient<'static>, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let contract_id = env.register(OracleMedianizer, ());
        let client = OracleMedianizerClient::new(&env, &contract_id);
        client.initialize(&admin, &3u32);
        (env, client, admin)
    }

    #[test]
    fn test_initialize() {
        let (_, _client, _admin) = setup();
        // Just verify initialization doesn't panic
    }

    #[test]
    fn test_add_oracle_source() {
        let (env, client, admin) = setup();
        let oracle = Address::generate(&env);
        client.add_oracle_source(&admin, &oracle);
    }

    #[test]
    fn test_submit_and_calculate_median() {
        let (env, client, admin) = setup();

        let oracle1 = Address::generate(&env);
        let oracle2 = Address::generate(&env);
        let oracle3 = Address::generate(&env);

        client.add_oracle_source(&admin, &oracle1);
        client.add_oracle_source(&admin, &oracle2);
        client.add_oracle_source(&admin, &oracle3);

        let asset = Address::generate(&env);

        // Submit prices
        client.submit_price(&oracle1, &asset, &1000000000i128, &DECIMALS).unwrap(); // $10.00
        client.submit_price(&oracle2, &asset, &1010000000i128, &DECIMALS).unwrap(); // $10.10
        client.submit_price(&oracle3, &asset, &990000000i128, &DECIMALS).unwrap();  // $9.90

        let sources = soroban_sdk::vec![&env, oracle1.clone(), oracle2.clone(), oracle3.clone()];
        let median = client.calculate_median(&asset, &sources).unwrap();

        // Median should be around 1000000000 ($10.00)
        assert!(median > 990000000 && median < 1010000000);
    }

    // ── Min/Max Outlier Exclusion Tests ────────────────────────────────

    #[test]
    fn test_outlier_exclusion_with_5_sources() {
        let (env, client, admin) = setup();

        let oracle1 = Address::generate(&env);
        let oracle2 = Address::generate(&env);
        let oracle3 = Address::generate(&env);
        let oracle4 = Address::generate(&env);
        let oracle5 = Address::generate(&env);

        client.add_oracle_source(&admin, &oracle1);
        client.add_oracle_source(&admin, &oracle2);
        client.add_oracle_source(&admin, &oracle3);
        client.add_oracle_source(&admin, &oracle4);
        client.add_oracle_source(&admin, &oracle5);

        let asset = Address::generate(&env);

        // Four honest feeds around $10 and one compromised feed at $1000
        client.submit_price(&oracle1, &asset, &1_000_000_000i128, &DECIMALS).unwrap(); // $10.00
        client.submit_price(&oracle2, &asset, &1_010_000_000i128, &DECIMALS).unwrap(); // $10.10
        client.submit_price(&oracle3, &asset, &990_000_000i128, &DECIMALS).unwrap();   // $9.90
        client.submit_price(&oracle4, &asset, &1_005_000_000i128, &DECIMALS).unwrap(); // $10.05
        client.submit_price(&oracle5, &asset, &100_000_000_000i128, &DECIMALS).unwrap(); // $1000 — outlier

        let sources = soroban_sdk::vec![
            &env,
            oracle1.clone(),
            oracle2.clone(),
            oracle3.clone(),
            oracle4.clone(),
            oracle5.clone()
        ];
        let median = client.calculate_median(&asset, &sources).unwrap();

        // With N=5, min ($9.90) and max ($1000) are removed
        // Remaining: [1_000_000_000, 1_005_000_000, 1_010_000_000]
        // Median should be 1_005_000_000 ($10.05)
        assert_eq!(median, 1_005_000_000);
    }

    #[test]
    fn test_outlier_exclusion_with_skewed_inputs() {
        let (env, client, admin) = setup();

        let oracle1 = Address::generate(&env);
        let oracle2 = Address::generate(&env);
        let oracle3 = Address::generate(&env);
        let oracle4 = Address::generate(&env);
        let oracle5 = Address::generate(&env);

        client.add_oracle_source(&admin, &oracle1);
        client.add_oracle_source(&admin, &oracle2);
        client.add_oracle_source(&admin, &oracle3);
        client.add_oracle_source(&admin, &oracle4);
        client.add_oracle_source(&admin, &oracle5);

        let asset = Address::generate(&env);

        // Skewed inputs: one very low, one very high, three clustered
        client.submit_price(&oracle1, &asset, &100i128, &DECIMALS).unwrap();           // $0.000001 — outlier
        client.submit_price(&oracle2, &asset, &1_000_000_000i128, &DECIMALS).unwrap(); // $10.00
        client.submit_price(&oracle3, &asset, &1_010_000_000i128, &DECIMALS).unwrap(); // $10.10
        client.submit_price(&oracle4, &asset, &1_005_000_000i128, &DECIMALS).unwrap(); // $10.05
        client.submit_price(&oracle5, &asset, &10_000_000_000i128, &DECIMALS).unwrap(); // $100 — outlier

        let sources = soroban_sdk::vec![
            &env,
            oracle1.clone(),
            oracle2.clone(),
            oracle3.clone(),
            oracle4.clone(),
            oracle5.clone()
        ];
        let median = client.calculate_median(&asset, &sources).unwrap();

        // Min (100) and max (10B) removed
        // Remaining: [1_000_000_000, 1_005_000_000, 1_010_000_000]
        // Median should be 1_005_000_000 ($10.05)
        assert_eq!(median, 1_005_000_000);
    }

    #[test]
    fn test_no_outlier_exclusion_with_3_sources() {
        let (env, client, admin) = setup();

        let oracle1 = Address::generate(&env);
        let oracle2 = Address::generate(&env);
        let oracle3 = Address::generate(&env);

        client.add_oracle_source(&admin, &oracle1);
        client.add_oracle_source(&admin, &oracle2);
        client.add_oracle_source(&admin, &oracle3);

        let asset = Address::generate(&env);

        // With N=3, no outlier removal
        client.submit_price(&oracle1, &asset, &1_000_000_000i128, &DECIMALS).unwrap();
        client.submit_price(&oracle2, &asset, &1_010_000_000i128, &DECIMALS).unwrap();
        client.submit_price(&oracle3, &asset, &995_000_000i128, &DECIMALS).unwrap();

        let sources = soroban_sdk::vec![&env, oracle1.clone(), oracle2.clone(), oracle3.clone()];
        let median = client.calculate_median(&asset, &sources).unwrap();

        // Sorted: [995_000_000, 1_000_000_000, 1_010_000_000]
        // Median should be 1_000_000_000
        assert_eq!(median, 1_000_000_000);
    }

    #[test]
    fn test_no_outlier_exclusion_with_4_sources() {
        let (env, client, admin) = setup();

        let oracle1 = Address::generate(&env);
        let oracle2 = Address::generate(&env);
        let oracle3 = Address::generate(&env);
        let oracle4 = Address::generate(&env);

        client.add_oracle_source(&admin, &oracle1);
        client.add_oracle_source(&admin, &oracle2);
        client.add_oracle_source(&admin, &oracle3);
        client.add_oracle_source(&admin, &oracle4);

        let asset = Address::generate(&env);

        // With N=4, no outlier removal
        client.submit_price(&oracle1, &asset, &1_000_000_000i128, &DECIMALS).unwrap();
        client.submit_price(&oracle2, &asset, &1_010_000_000i128, &DECIMALS).unwrap();
        client.submit_price(&oracle3, &asset, &995_000_000i128, &DECIMALS).unwrap();
        client.submit_price(&oracle4, &asset, &1_005_000_000i128, &DECIMALS).unwrap();

        let sources = soroban_sdk::vec![
            &env,
            oracle1.clone(),
            oracle2.clone(),
            oracle3.clone(),
            oracle4.clone()
        ];
        let median = client.calculate_median(&asset, &sources).unwrap();

        // Sorted: [995_000_000, 1_000_000_000, 1_005_000_000, 1_010_000_000]
        // Median = (1_000_000_000 + 1_005_000_000) / 2 = 1_002_500_000
        assert_eq!(median, 1_002_500_000);
    }

    #[test]
    fn test_outlier_exclusion_with_6_sources() {
        let (env, client, admin) = setup();

        let oracle1 = Address::generate(&env);
        let oracle2 = Address::generate(&env);
        let oracle3 = Address::generate(&env);
        let oracle4 = Address::generate(&env);
        let oracle5 = Address::generate(&env);
        let oracle6 = Address::generate(&env);

        client.add_oracle_source(&admin, &oracle1);
        client.add_oracle_source(&admin, &oracle2);
        client.add_oracle_source(&admin, &oracle3);
        client.add_oracle_source(&admin, &oracle4);
        client.add_oracle_source(&admin, &oracle5);
        client.add_oracle_source(&admin, &oracle6);

        let asset = Address::generate(&env);

        // Six sources with outliers on both ends
        client.submit_price(&oracle1, &asset, &100i128, &DECIMALS).unwrap();           // $0.000001 — outlier
        client.submit_price(&oracle2, &asset, &1_000_000_000i128, &DECIMALS).unwrap(); // $10.00
        client.submit_price(&oracle3, &asset, &1_010_000_000i128, &DECIMALS).unwrap(); // $10.10
        client.submit_price(&oracle4, &asset, &1_005_000_000i128, &DECIMALS).unwrap(); // $10.05
        client.submit_price(&oracle5, &asset, &1_015_000_000i128, &DECIMALS).unwrap(); // $10.15
        client.submit_price(&oracle6, &asset, &10_000_000_000i128, &DECIMALS).unwrap(); // $100 — outlier

        let sources = soroban_sdk::vec![
            &env,
            oracle1.clone(),
            oracle2.clone(),
            oracle3.clone(),
            oracle4.clone(),
            oracle5.clone(),
            oracle6.clone()
        ];
        let median = client.calculate_median(&asset, &sources).unwrap();

        // Min (100) and max (10B) removed
        // Remaining: [1_000_000_000, 1_005_000_000, 1_010_000_000, 1_015_000_000]
        // Median = (1_005_000_000 + 1_010_000_000) / 2 = 1_007_500_000
        assert_eq!(median, 1_007_500_000);
    }

    // ── Quorum, authorization and staleness hardening tests ──────────────

    /// Registers `n` authorized oracles and returns them.
    fn fund_sources(
        env: &Env,
        client: &OracleMedianizerClient<'static>,
        admin: &Address,
        n: usize,
    ) -> Vec<Address> {
        let mut oracles = Vec::new(env);
        for _ in 0..n {
            let oracle = Address::generate(env);
            client.add_oracle_source(admin, &oracle);
            oracles.push_back(oracle);
        }
        oracles
    }

    #[test]
    fn test_quorum_rejects_too_few_supplied_sources() {
        let (env, client, admin) = setup();
        let oracles = fund_sources(&env, &client, &admin, 3);
        let asset = Address::generate(&env);

        for (i, oracle) in oracles.iter().enumerate() {
            client
                .submit_price(&oracle, &asset, &(1_000_000_000i128 * (i as i128 + 1)), &DECIMALS)
                .unwrap();
        }

        // Only two of the three required sources are supplied.
        let too_few = soroban_sdk::vec![&env, oracles.get(0).unwrap(), oracles.get(1).unwrap()];
        assert_eq!(
            client.try_calculate_median(&asset, &too_few),
            Err(Ok(Error::MinSourcesNotMet))
        );
    }

    #[test]
    fn test_duplicate_source_does_not_satisfy_quorum() {
        let (env, client, admin) = setup();
        let oracles = fund_sources(&env, &client, &admin, 3);
        let asset = Address::generate(&env);

        client
            .submit_price(&oracles.get(0).unwrap(), &asset, &1_000_000_000i128, &DECIMALS)
            .unwrap();

        // Same address repeated three times: one vote, quorum of three.
        let repeated = soroban_sdk::vec![
            &env,
            oracles.get(0).unwrap(),
            oracles.get(0).unwrap(),
            oracles.get(0).unwrap()
        ];
        assert_eq!(
            client.try_calculate_median(&asset, &repeated),
            Err(Ok(Error::InsufficientValidFeeds))
        );
    }

    #[test]
    fn test_unauthorized_source_is_excluded_from_median() {
        let (env, client, admin) = setup();
        let oracles = fund_sources(&env, &client, &admin, 3);
        let attacker = Address::generate(&env);
        let asset = Address::generate(&env);

        for oracle in oracles.iter() {
            client
                .submit_price(&oracle, &asset, &1_000_000_000i128, &DECIMALS)
                .unwrap();
        }

        // Submitting a bogus price for an unauthorized source reverts outright.
        assert_eq!(
            client.try_submit_price(&attacker, &asset, &1i128, &DECIMALS),
            Err(Ok(Error::UnauthorizedOracle))
        );

        // Even if a leftover feed existed for that address, it is ignored and the
        // honest three still set the median.
        let with_attacker = soroban_sdk::vec![
            &env,
            oracles.get(0).unwrap(),
            oracles.get(1).unwrap(),
            oracles.get(2).unwrap(),
            attacker.clone()
        ];
        assert_eq!(
            client.calculate_median(&asset, &with_attacker).unwrap(),
            1_000_000_000
        );
    }

    #[test]
    fn test_stale_feed_is_excluded_from_median() {
        let (env, client, admin) = setup();
        let oracles = fund_sources(&env, &client, &admin, 3);
        let asset = Address::generate(&env);

        client
            .submit_price(&oracles.get(0).unwrap(), &asset, &1_000_000_000i128, &DECIMALS)
            .unwrap();
        client
            .submit_price(&oracles.get(1).unwrap(), &asset, &1_010_000_000i128, &DECIMALS)
            .unwrap();
        client
            .submit_price(&oracles.get(2).unwrap(), &asset, &1_020_000_000i128, &DECIMALS)
            .unwrap();

        // The first oracle goes quiet for longer than the staleness window.
        env.ledger().with_mut(|l| l.timestamp += 3_700);
        client
            .submit_price(&oracles.get(1).unwrap(), &asset, &2_000_000_000i128, &DECIMALS)
            .unwrap();
        client
            .submit_price(&oracles.get(2).unwrap(), &asset, &2_020_000_000i128, &DECIMALS)
            .unwrap();

        // Only two fresh feeds remain, below the quorum of three.
        let all = soroban_sdk::vec![
            &env,
            oracles.get(0).unwrap(),
            oracles.get(1).unwrap(),
            oracles.get(2).unwrap()
        ];
        assert_eq!(
            client.try_calculate_median(&asset, &all),
            Err(Ok(Error::InsufficientValidFeeds))
        );
    }

    #[test]
    fn test_median_averages_only_fresh_feeds() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let contract_id = env.register(OracleMedianizer, ());
        let client = OracleMedianizerClient::new(&env, &contract_id);
        // Quorum of two so one lapsed feed still leaves a valid set.
        client.initialize(&admin, &2u32);

        let oracles = fund_sources(&env, &client, &admin, 3);
        let asset = Address::generate(&env);

        client
            .submit_price(&oracles.get(0).unwrap(), &asset, &1_000_000_000i128, &DECIMALS)
            .unwrap();

        env.ledger().with_mut(|l| l.timestamp += 3_700);
        client
            .submit_price(&oracles.get(1).unwrap(), &asset, &2_000_000_000i128, &DECIMALS)
            .unwrap();
        client
            .submit_price(&oracles.get(2).unwrap(), &asset, &2_020_000_000i128, &DECIMALS)
            .unwrap();

        let all = soroban_sdk::vec![
            &env,
            oracles.get(0).unwrap(),
            oracles.get(1).unwrap(),
            oracles.get(2).unwrap()
        ];

        // The lapsed $10 feed is dropped: median of [2_000_000_000, 2_020_000_000].
        assert_eq!(client.calculate_median(&asset, &all).unwrap(), 2_010_000_000);
    }

    #[test]
    fn test_mismatched_decimals_are_rejected() {
        let (env, client, admin) = setup();
        let oracles = fund_sources(&env, &client, &admin, 3);
        let asset = Address::generate(&env);

        // A whole-unit quote where a 1e8-scaled quote is expected.
        assert_eq!(
            client.try_submit_price(&oracles.get(0).unwrap(), &asset, &10i128, &0u32),
            Err(Ok(Error::DecimalsMismatch))
        );

        client
            .submit_price(&oracles.get(0).unwrap(), &asset, &1_000_000_000i128, &DECIMALS)
            .unwrap();

        // Admin can move the scale, and the old scale is then rejected.
        client.set_decimals(&admin, &7);
        assert_eq!(client.get_decimals(), 7);
        assert_eq!(
            client.try_submit_price(&oracles.get(1).unwrap(), &asset, &10_000_000i128, &DECIMALS),
            Err(Ok(Error::DecimalsMismatch))
        );
        client
            .submit_price(&oracles.get(1).unwrap(), &asset, &10_000_000i128, &7)
            .unwrap();
    }

    #[test]
    fn test_non_positive_price_is_rejected() {
        let (env, client, admin) = setup();
        let oracle = Address::generate(&env);
        client.add_oracle_source(&admin, &oracle);
        let asset = Address::generate(&env);

        assert_eq!(
            client.try_submit_price(&oracle, &asset, &0i128, &DECIMALS),
            Err(Ok(Error::NonPositivePrice))
        );
        assert_eq!(
            client.try_submit_price(&oracle, &asset, &-5i128, &DECIMALS),
            Err(Ok(Error::NonPositivePrice))
        );
    }

    #[test]
    fn test_median_price_reports_missing_and_stale() {
        let (env, client, admin) = setup();
        let oracles = fund_sources(&env, &client, &admin, 3);
        let asset = Address::generate(&env);

        assert_eq!(
            client.try_get_median_price(&asset),
            Err(Ok(Error::NoMedianPrice))
        );

        for oracle in oracles.iter() {
            client
                .submit_price(&oracle, &asset, &1_000_000_000i128, &DECIMALS)
                .unwrap();
        }
        let all = soroban_sdk::vec![
            &env,
            oracles.get(0).unwrap(),
            oracles.get(1).unwrap(),
            oracles.get(2).unwrap()
        ];
        client.calculate_median(&asset, &all).unwrap();
        assert_eq!(client.get_median_price(&asset).unwrap(), 1_000_000_000);

        // The stored median ages out with the configured window.
        env.ledger().with_mut(|l| l.timestamp += 3_700);
        assert_eq!(
            client.try_get_median_price(&asset),
            Err(Ok(Error::StaleMedian))
        );
    }

    #[test]
    fn test_admin_configures_staleness_window() {
        let (env, client, admin) = setup();
        assert_eq!(client.get_max_staleness(), 3_600);

        client.set_max_staleness(&admin, &60);
        assert_eq!(client.get_max_staleness(), 60);

        let stranger = Address::generate(&env);
        assert!(client.try_set_max_staleness(&stranger, &120).is_err());
        assert_eq!(client.get_max_staleness(), 60);
    }

    #[test]
    #[should_panic(expected = "min_sources must be positive")]
    fn test_initialize_rejects_zero_quorum() {
        let env = Env::default();
        env.mock_all_auths();
        let admin = Address::generate(&env);
        let contract_id = env.register(OracleMedianizer, ());
        let client = OracleMedianizerClient::new(&env, &contract_id);
        client.initialize(&admin, &0u32);
    }
}
