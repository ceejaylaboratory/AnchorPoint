//! DESIGN APPROACH: Option A — Per-action cooldown map
//! Rationale: In an admin context, separating cooldowns ensures emergency functions remain available even if regular maintenance functions were just called.

use crate::rate_limit::{ActionType, RateLimiter, RateLimitError};
use crate::Error;
use soroban_sdk::{contracttype, symbol_short, Address, Env};

/// Storage key for the shared pause flag.
#[contracttype]
#[derive(Clone)]
pub enum PauseDataKey {
    Paused,
}

/// Event emitted when the protocol is paused.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PausedEvent {
    pub admin: Address,
}

/// Event emitted when the protocol is unpaused.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UnpausedEvent {
    pub admin: Address,
}

/// Admin module wrapper.
/// Contains the sensitive protocol operations that require rate limiting.
pub struct Admin;

impl Admin {
    /// Returns true if the protocol is currently paused.
    pub fn is_paused(env: &Env) -> bool {
        env.storage()
            .instance()
            .get(&PauseDataKey::Paused)
            .unwrap_or(false)
    }

    /// Guard used by sensitive operations to block execution while paused.
    pub fn require_not_paused(env: &Env) -> Result<(), Error> {
        if Self::is_paused(env) {
            return Err(Error::Paused);
        }
        Ok(())
    }

    /// Pause the protocol. Admin-only.
    ///
    /// Emergency pause is intentionally NOT rate limited so that incident
    /// response is never delayed by a cooldown window.
    pub fn pause(env: Env, admin: Address) -> Result<(), Error> {
        admin.require_auth();

        if Self::is_paused(&env) {
            return Err(Error::AlreadyPaused);
        }

        env.storage().instance().set(&PauseDataKey::Paused, &true);

        env.events()
            .publish((symbol_short!("paused"),), PausedEvent { admin });

        Ok(())
    }

    /// Unpause the protocol. Admin-only.
    ///
    /// Unpause is rate limited to prevent an attacker with a compromised admin
    /// key from rapidly toggling the pause state.
    pub fn unpause(env: Env, admin: Address) -> Result<(), Error> {
        admin.require_auth();

        RateLimiter::check_and_update(&env, ActionType::Unpause)
            .map_err(|_: RateLimitError| Error::Unauthorized)?;

        if !Self::is_paused(&env) {
            return Err(Error::NotPaused);
        }

        env.storage().instance().set(&PauseDataKey::Paused, &false);

        env.events()
            .publish((symbol_short!("unpaused"),), UnpausedEvent { admin });

        Ok(())
    }

    pub fn update_oracle(env: Env, admin: Address, _feed_id: u32, _price: i128) -> Result<(), Error> {
        admin.require_auth();

        Self::require_not_paused(&env)?;

        // Security: Admin key compromise during lockout
        // If the cooldown is active and the admin key is compromised, the attacker must still wait out 
        // the cooldown. This provides an essential time window to intervene.
        RateLimiter::check_and_update(&env, ActionType::UpdateOracle)
            .map_err(|_: RateLimitError| Error::Unauthorized)?;
        
        // ... oracle updating logic ...
        Ok(())
    }

    pub fn set_fee(env: Env, admin: Address, _new_fee: u32) -> Result<(), Error> {
        admin.require_auth();

        Self::require_not_paused(&env)?;

        // Independent action cooldown allows setting fees even if the oracle was just updated.
        RateLimiter::check_and_update(&env, ActionType::SetFee)
            .map_err(|_: RateLimitError| Error::Unauthorized)?;
        
        // ... fee setting logic ...
        Ok(())
    }
}