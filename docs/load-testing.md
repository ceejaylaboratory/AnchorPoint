# Load and Performance Testing

AnchorPoint uses [k6](https://k6.io/) (`tests/load/k6_sep_test.js`) to exercise critical anchor endpoints under load:

- **Auth**: `GET /auth` (SEP-10 challenge)
- **KYC**: `GET /sep12/customer`
- **Quote**: `GET /sep38/price`
- **Deposit / Withdrawal**: `POST /sep24/transactions/deposit/interactive`, `POST /sep24/transactions/withdraw/interactive`
- **Transaction List**: `GET /sep24/transactions`

## SLO Thresholds

- `http_req_duration`: `p(95) < 200ms`
- `http_req_failed`: `< 1%`
- `errors`: `< 1%`

## Running

```bash
cd backend
BASE_URL=http://localhost:3002 AUTH_TOKEN=<jwt> npm run test:load
```
