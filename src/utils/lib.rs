#![no_std]
pub mod contract_metadata;
pub mod events;
pub mod fees;
pub mod storage;

/// Typed arithmetic errors returned by the checked math helpers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MathError {
    /// Addition would overflow the target type.
    Overflow,
    /// Subtraction would underflow the target type.
    Underflow,
    /// Multiplication would overflow the target type.
    MulOverflow,
    /// Division by zero was attempted.
    DivisionByZero,
    /// A zero amount was supplied where a positive amount is required.
    ZeroAmount,
    /// A ratio/percentage was outside the valid range (e.g. > 100%).
    InvalidRatio,
    /// A value was negative where a non-negative value is required.
    NegativeValue,
    /// A conversion between numeric types failed (e.g. narrowing).
    ConversionError,
}

/// Checked addition for user-controlled amounts.
pub fn checked_add(a: i128, b: i128) -> Result<i128, MathError> {
    a.checked_add(b).ok_or(MathError::Overflow)
}

/// Checked subtraction for user-controlled amounts.
pub fn checked_sub(a: i128, b: i128) -> Result<i128, MathError> {
    a.checked_sub(b).ok_or(MathError::Underflow)
}

/// Checked multiplication for user-controlled amounts.
pub fn checked_mul(a: i128, b: i128) -> Result<i128, MathError> {
    a.checked_mul(b).ok_or(MathError::MulOverflow)
}

/// Checked division for user-controlled amounts.
pub fn checked_div(a: i128, b: i128) -> Result<i128, MathError> {
    if b == 0 {
        return Err(MathError::DivisionByZero);
    }
    a.checked_div(b).ok_or(MathError::Overflow)
}

/// Saturating addition for user-controlled amounts.
pub fn saturating_add(a: i128, b: i128) -> i128 {
    a.saturating_add(b)
}

/// Saturating subtraction for user-controlled amounts.
pub fn saturating_sub(a: i128, b: i128) -> i128 {
    a.saturating_sub(b)
}

/// Saturating multiplication for user-controlled amounts.
pub fn saturating_mul(a: i128, b: i128) -> i128 {
    a.saturating_mul(b)
}

/// Validates that an amount is strictly positive.
pub fn require_positive(amount: i128) -> Result<i128, MathError> {
    if amount < 0 {
        return Err(MathError::NegativeValue);
    }
    if amount == 0 {
        return Err(MathError::ZeroAmount);
    }
    Ok(amount)
}

/// Validates that an amount is non-negative (zero allowed).
pub fn require_non_negative(amount: i128) -> Result<i128, MathError> {
    if amount < 0 {
        return Err(MathError::NegativeValue);
    }
    Ok(amount)
}

/// Validates a ratio expressed in basis points (0..=10_000).
pub fn require_bps(bps: i128) -> Result<i128, MathError> {
    if bps < 0 || bps > 10_000 {
        return Err(MathError::InvalidRatio);
    }
    Ok(bps)
}

/// Applies a basis-point ratio to an amount using checked math.
/// `bps` must be within 0..=10_000.
pub fn apply_bps(amount: i128, bps: i128) -> Result<i128, MathError> {
    require_non_negative(amount)?;
    require_bps(bps)?;
    let product = checked_mul(amount, bps)?;
    checked_div(product, 10_000)
}

/// Safely converts an i128 to u128, rejecting negative values.
pub fn to_u128(value: i128) -> Result<u128, MathError> {
    if value < 0 {
        return Err(MathError::NegativeValue);
    }
    u128::try_from(value).map_err(|_| MathError::ConversionError)
}

/// Safely converts a u128 to i128, rejecting values that exceed i128::MAX.
pub fn to_i128(value: u128) -> Result<i128, MathError> {
    i128::try_from(value).map_err(|_| MathError::ConversionError)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checked_add_handles_overflow() {
        assert_eq!(checked_add(1, 2), Ok(3));
        assert_eq!(checked_add(i128::MAX, 1), Err(MathError::Overflow));
        assert_eq!(checked_add(i128::MIN, -1), Err(MathError::Overflow));
    }

    #[test]
    fn checked_sub_handles_underflow() {
        assert_eq!(checked_sub(5, 2), Ok(3));
        assert_eq!(checked_sub(i128::MIN, 1), Err(MathError::Underflow));
    }

    #[test]
    fn checked_mul_handles_overflow() {
        assert_eq!(checked_mul(3, 4), Ok(12));
        assert_eq!(checked_mul(i128::MAX, 2), Err(MathError::MulOverflow));
    }

    #[test]
    fn checked_div_handles_zero() {
        assert_eq!(checked_div(10, 2), Ok(5));
        assert_eq!(checked_div(10, 0), Err(MathError::DivisionByZero));
    }

    #[test]
    fn saturating_helpers_clamp() {
        assert_eq!(saturating_add(i128::MAX, 1), i128::MAX);
        assert_eq!(saturating_sub(i128::MIN, 1), i128::MIN);
        assert_eq!(saturating_mul(i128::MAX, 2), i128::MAX);
    }

    #[test]
    fn require_positive_rejects_zero_and_negative() {
        assert_eq!(require_positive(1), Ok(1));
        assert_eq!(require_positive(0), Err(MathError::ZeroAmount));
        assert_eq!(require_positive(-1), Err(MathError::NegativeValue));
    }

    #[test]
    fn require_non_negative_allows_zero() {
        assert_eq!(require_non_negative(0), Ok(0));
        assert_eq!(require_non_negative(-1), Err(MathError::NegativeValue));
    }

    #[test]
    fn require_bps_boundaries() {
        assert_eq!(require_bps(0), Ok(0));
        assert_eq!(require_bps(10_000), Ok(10_000));
        assert_eq!(require_bps(-1), Err(MathError::InvalidRatio));
        assert_eq!(require_bps(10_001), Err(MathError::InvalidRatio));
    }

    #[test]
    fn apply_bps_checked() {
        assert_eq!(apply_bps(1_000, 500), Ok(50));
        assert_eq!(apply_bps(1_000, 10_000), Ok(1_000));
        assert_eq!(apply_bps(1_000, 0), Ok(0));
        assert_eq!(apply_bps(-1, 500), Err(MathError::NegativeValue));
        assert_eq!(apply_bps(1_000, 10_001), Err(MathError::InvalidRatio));
        assert_eq!(apply_bps(i128::MAX, 10_000), Err(MathError::MulOverflow));
    }

    #[test]
    fn conversions_checked() {
        assert_eq!(to_u128(0), Ok(0));
        assert_eq!(to_u128(-1), Err(MathError::NegativeValue));
        assert_eq!(to_i128(0), Ok(0));
        assert_eq!(to_i128(u128::MAX), Err(MathError::ConversionError));
    }
}