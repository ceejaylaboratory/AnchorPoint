import promClient, { Counter, Histogram, Registry, Gauge } from 'prom-client';

export class MetricsService {
  private registry: Registry;
  private requestCounter: Counter<string>;
  private httpRequestDuration: Histogram<string>;
  private httpRequestsTotal: Counter<string>;
  private activeConnections: Gauge<string>;
  private activeWebSockets: Gauge<string>;
  private activeSseConnections: Gauge<string>;
  private errorCounter: Counter<string>;
  private dbQueryDuration: Histogram<string>;
  private apiVersionGauge: Gauge<string>;
  private sep38QuoteRequests: Counter<string>;
  private sep38QuoteDuration: Histogram<string>;
  private dbConnectionsActive: Gauge<string>;
  private dbConnectionsLimit: Gauge<string>;
  private dbPoolConnectionsActive: Gauge<string>;
  private dbConnectionHealth: Gauge<string>;
  private dbReconnectTotal: Counter<string>;
  private dbHealthcheckFailuresTotal: Counter<string>;
  private sepTransactionsTotal: Counter<string>;
  private sepTransactionDuration: Histogram<string>;
  private kycVerificationTotal: Counter<string>;
  private transactionReconciliationTotal: Counter<string>;
  private sepFlowDuration: Histogram<string>;
  private batchPaymentOperationsTotal: Counter<string>;
  private redisFailoverEventsTotal: Counter<string>;
  private redisConnectedClients: Gauge<string>;
  private financialReconciliationTotal: Counter<string>;
  private reconciliationMismatchTotal: Counter<string>;
  private rpcNodeHealth: Gauge<string>;
  private rpcNodeFailoverTotal: Counter<string>;
  private rpcNodeRecoveryTotal: Counter<string>;
  private sepTransactionCompletionDuration: Histogram<string>;
  private rateLimitHitsTotal: Counter<string>;
  private authFailuresTotal: Counter<string>;
  private webhookRejectsTotal: Counter<string>;
  private queueLagSeconds: Gauge<string>;
  private queueLagObservations: Histogram<string>;
  private sloAvailabilityRatio: Gauge<string>;
  private sloTransactionSuccessRatio: Gauge<string>;
  private contractPauseTransitionsTotal: Counter<string>;
  private contractPaused: Gauge<string>;
  private stellarSequenceConflictsTotal: Counter<string>;
  private stellarSubmissionRetriesTotal: Counter<string>;
  private stellarSubmissionUnknownTotal: Counter<string>;
  private stellarAccountLockTotal: Counter<string>;
  private stellarAccountLockWaitSeconds: Histogram<string>;

  constructor() {
    this.registry = new promClient.Registry();
    
    // Set default labels for all metrics
    this.registry.setDefaultLabels({
      app: 'anchorpoint-backend',
      environment: process.env.NODE_ENV || 'development',
    });

    // Add default metrics (CPU, memory, etc.)
    promClient.collectDefaultMetrics({ register: this.registry });

    // Custom counter for total requests
    // SLO: API availability (SLO-1) — success ratio derived from 5xx vs total requests.
    this.requestCounter = new promClient.Counter({
      name: 'anchorpoint_requests_total',
      help: 'Total number of requests received (SLO-1 API availability: denominator for success ratio)',
      labelNames: ['method', 'endpoint'] as const,
      registers: [this.registry],
    });

    // Total HTTP requests with status codes
    // SLO: API availability (SLO-1) — 5xx responses count against the availability budget.
    this.httpRequestsTotal = new promClient.Counter({
      name: 'http_requests_total',
      help: 'Total number of HTTP requests by status code (SLO-1 API availability: 5xx vs total)',
      labelNames: ['method', 'path', 'status_code', 'status_class'] as const,
      registers: [this.registry],
    });

    // Histogram for request duration
    // SLO: API latency (SLO-2) — p95/p99 request latency targets.
    this.httpRequestDuration = new promClient.Histogram({
      name: 'http_request_duration_seconds',
      help: 'Duration of HTTP requests in seconds (SLO-2 API latency: p95/p99 targets)',
      labelNames: ['method', 'path'] as const,
      buckets: [0.01, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10],
      registers: [this.registry],
    });

    // Gauge for active connections
    this.activeConnections = new promClient.Gauge({
      name: 'http_active_connections',
      help: 'Number of active HTTP connections',
      registers: [this.registry],
    });

    // Gauge for active WebSocket (socket.io) connections
    this.activeWebSockets = new promClient.Gauge({
      name: 'websocket_active_connections',
      help: 'Number of active WebSocket connections',
      registers: [this.registry],
    });

    // Gauge for active Server-Sent Events (SSE) streams
    this.activeSseConnections = new promClient.Gauge({
      name: 'sse_active_connections',
      help: 'Number of active Server-Sent Events connections',
      registers: [this.registry],
    });

    // Error counter
    this.errorCounter = new promClient.Counter({
      name: 'anchorpoint_errors_total',
      help: 'Total number of errors by type',
      labelNames: ['error_type', 'endpoint'] as const,
      registers: [this.registry],
    });

    // Database query duration
    this.dbQueryDuration = new promClient.Histogram({
      name: 'db_query_duration_seconds',
      help: 'Duration of database queries in seconds',
      labelNames: ['query_type'] as const,
      buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1],
      registers: [this.registry],
    });

    // API version info
    this.apiVersionGauge = new promClient.Gauge({
      name: 'anchorpoint_api_version_info',
      help: 'API version information',
      labelNames: ['version'] as const,
      registers: [this.registry],
    });

    this.apiVersionGauge.set({ version: '1.0.0' }, 1);

    // SEP-38 quote request counter
    this.sep38QuoteRequests = new promClient.Counter({
      name: 'sep38_quote_requests_total',
      help: 'Total number of SEP-38 quote requests',
      labelNames: ['status'] as const,
      registers: [this.registry],
    });

    // SEP-38 quote duration histogram
    this.sep38QuoteDuration = new promClient.Histogram({
      name: 'sep38_quote_duration_seconds',
      help: 'Duration of SEP-38 quote requests in seconds',
      labelNames: ['status'] as const,
      buckets: [0.01, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10],
      registers: [this.registry],
    });

    // #1008: Database connection pool gauges. Consumed by the
    // `DatabaseConnectionExhausted` Prometheus alert rule.
    this.dbConnectionsActive = new promClient.Gauge({
      name: 'db_connections_active',
      help: 'Number of active database connections',
      labelNames: ['pool'] as const,
      registers: [this.registry],
    });

    this.dbConnectionsLimit = new promClient.Gauge({
      name: 'db_connections_limit',
      help: 'Maximum number of database connections in the pool',
      labelNames: ['pool'] as const,
      registers: [this.registry],
    });

    this.dbPoolConnectionsActive = new promClient.Gauge({
      name: 'db_pool_connections_active',
      help: 'Number of active connections in the database connection pool',
      labelNames: ['pool'] as const,
      registers: [this.registry],
    });

    // #1588: connection health and automatic reconnect signals.
    this.dbConnectionHealth = new promClient.Gauge({
      name: 'db_connection_health',
      help: 'Whether the most recent database health check succeeded (1 = up, 0 = down)',
      registers: [this.registry],
    });

    this.dbReconnectTotal = new promClient.Counter({
      name: 'db_reconnect_total',
      help: 'Total number of Prisma pool reconnections after repeated health-check failures',
      registers: [this.registry],
    });

    this.dbHealthcheckFailuresTotal = new promClient.Counter({
      name: 'db_healthcheck_failures_total',
      help: 'Total number of failed database health checks',
      registers: [this.registry],
    });

    // SEP Transaction Volume & Latency Metrics (Issue #917)
    // SLO: Transaction success (SLO-3) — completed vs error ratio per SEP/asset.
    this.sepTransactionsTotal = new promClient.Counter({
      name: 'anchor_sep_transactions_total',
      help: 'Total number of SEP protocol transactions by SEP type, asset, and status (SLO-3 transaction success ratio)',
      labelNames: ['sep', 'asset_code', 'status'] as const,
      registers: [this.registry],
    });

    // SLO: Transaction latency (SLO-4) — processing duration per SEP operation.
    this.sepTransactionDuration = new promClient.Histogram({
      name: 'anchor_sep_transaction_duration_seconds',
      help: 'Duration of SEP transaction processing in seconds (SLO-4 transaction latency)',
      labelNames: ['sep', 'operation'] as const,
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
      registers: [this.registry],
    });

    this.kycVerificationTotal = new promClient.Counter({
      name: 'anchor_kyc_verification_total',
      help: 'Total number of KYC verifications processed',
      labelNames: ['status', 'provider'] as const,
      registers: [this.registry],
    });

    // #1342: Outcomes of the pending_stellar transaction reconciliation job
    this.transactionReconciliationTotal = new promClient.Counter({
      name: 'transaction_reconciliation_total',
      help: 'Total number of transaction status reconciliations by outcome',
      labelNames: ['outcome'] as const,
      registers: [this.registry],
    });

    // #1330: Per-SEP flow latency for SLA monitoring (SEP-6, SEP-10, SEP-24, SEP-31)
    this.sepFlowDuration = new promClient.Histogram({
      name: 'sep_flow_duration_seconds',
      help: 'Duration of SEP flow requests in seconds by SEP, operation, and status',
      labelNames: ['sep', 'operation', 'status'] as const,
      buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [this.registry],
    });

    // #1521: Batch payment counters keyed by batch_id so each batch's metrics
    // can be inspected independently. Avoids cumulative drift across batches.
    this.batchPaymentOperationsTotal = new promClient.Counter({
      name: 'anchor_batch_payment_operations_total',
      help: 'Total number of payment operations processed per batch, labelled by batch_id, asset_code, and status',
      labelNames: ['batch_id', 'asset_code', 'status'] as const,
      registers: [this.registry],
    });

    // Per-account Stellar submission serialization. Deliberately not labelled
    // by account to keep cardinality bounded; accounts are in the logs.
    this.stellarSequenceConflictsTotal = new promClient.Counter({
      name: 'stellar_sequence_conflicts_total',
      help: 'Total number of Stellar submissions rejected with tx_bad_seq, by flow',
      labelNames: ['flow'] as const,
      registers: [this.registry],
    });
    this.stellarSubmissionRetriesTotal = new promClient.Counter({
      name: 'stellar_submission_retries_total',
      help: 'Total number of Stellar submission retries, by flow and reason',
      labelNames: ['flow', 'reason'] as const,
      registers: [this.registry],
    });
    this.stellarSubmissionUnknownTotal = new promClient.Counter({
      name: 'stellar_submission_unknown_total',
      help: 'Total number of Stellar submissions whose outcome could not be established, by flow',
      labelNames: ['flow'] as const,
      registers: [this.registry],
    });
    this.stellarAccountLockTotal = new promClient.Counter({
      name: 'stellar_account_lock_total',
      help: 'Per-account submission lock outcomes (acquired, timeout, unavailable, lost)',
      labelNames: ['outcome'] as const,
      registers: [this.registry],
    });
    this.stellarAccountLockWaitSeconds = new promClient.Histogram({
      name: 'stellar_account_lock_wait_seconds',
      help: 'Time spent waiting for the per-account submission lock in seconds',
      labelNames: ['outcome'] as const,
      buckets: [0.01, 0.1, 0.5, 1, 5, 10, 30, 60],
      registers: [this.registry],
    });

    // #1677: Redis Sentinel failover events (e.g. +switch-master, +reboot, +sdown)
    this.redisFailoverEventsTotal = new promClient.Counter({
      name: 'redis_failover_events_total',
      help: 'Total number of Redis Sentinel failover events by event type and master identity',
      labelNames: ['event', 'old_master', 'new_master'] as const,
      registers: [this.registry],
    });

    // #1677: Number of clients currently connected to the Redis instance
    this.redisConnectedClients = new promClient.Gauge({
      name: 'redis_connected_clients',
      help: 'Number of clients currently connected to Redis',
      registers: [this.registry],
    });

    // Financial reconciliation metrics
    this.financialReconciliationTotal = new promClient.Counter({
      name: 'financial_reconciliation_total',
      help: 'Total number of financial reconciliation checks by asset and outcome',
      labelNames: ['asset_code', 'outcome'] as const,
      registers: [this.registry],
    });

    // Reconciliation mismatch counter (alert metric)
    this.reconciliationMismatchTotal = new promClient.Counter({
      name: 'reconciliation_mismatch_total',
      help: 'Total number of reconciliation mismatches detected',
      labelNames: ['asset_code'] as const,
      registers: [this.registry],
    });

    // #1587: circuit-breaker state for Horizon and Soroban RPC endpoints.
    this.rpcNodeHealth = new promClient.Gauge({
      name: 'rpc_node_health',
      help: 'Health state of a Horizon or Soroban RPC endpoint (1 healthy, 0 degraded)',
      labelNames: ['provider', 'node_index'] as const,
      registers: [this.registry],
    });

    this.rpcNodeFailoverTotal = new promClient.Counter({
      name: 'rpc_node_failover_total',
      help: 'Total number of failovers away from a degraded Horizon or Soroban RPC endpoint',
      labelNames: ['provider', 'from_node', 'to_node', 'reason'] as const,
      registers: [this.registry],
    });

    this.rpcNodeRecoveryTotal = new promClient.Counter({
      name: 'rpc_node_recovery_total',
      help: 'Total number of recoveries of a previously degraded Horizon or Soroban RPC endpoint',
      labelNames: ['provider', 'node_index'] as const,
      registers: [this.registry],
    });

    // #1600: SEP transaction end-to-end completion duration histogram.
    // Records the elapsed time from transaction creation to a terminal status
    // (completed or error). Buckets are sized for financial flows where
    // typical completion times range from seconds to 30 minutes.
    this.sepTransactionCompletionDuration = new promClient.Histogram({
      name: 'sep_transaction_duration_seconds',
      help: 'End-to-end duration of SEP transactions from creation to terminal status (completed/error) (SLO-4 transaction latency)',
      labelNames: ['sep_type', 'asset', 'status'] as const,
      buckets: [10, 30, 60, 120, 300, 600, 1800],
      registers: [this.registry],
    });

    // #1839: API rate-limit and abuse monitoring metrics.
    this.rateLimitHitsTotal = new promClient.Counter({
      name: 'rate_limit_hits_total',
      help: 'Total number of requests rejected by rate limiting',
      labelNames: ['route', 'limit'] as const,
      registers: [this.registry],
    });

    this.authFailuresTotal = new promClient.Counter({
      name: 'auth_failures_total',
      help: 'Total number of authentication failures by reason',
      labelNames: ['reason'] as const,
      registers: [this.registry],
    });

    this.webhookRejectsTotal = new promClient.Counter({
      name: 'webhook_rejects_total',
      help: 'Total number of rejected webhook deliveries by reason',
      labelNames: ['reason'] as const,
      registers: [this.registry],
    });

    // SLO: Queue lag (SLO-5) — age of the oldest pending job in each queue.
    this.queueLagSeconds = new promClient.Gauge({
      name: 'queue_lag_seconds',
      help: 'Age in seconds of the oldest pending item in a queue (SLO-5 queue lag)',
      labelNames: ['queue'] as const,
      registers: [this.registry],
    });

    // SLO: Queue lag (SLO-5) — distribution of queue lag observations for p95 tracking.
    this.queueLagObservations = new promClient.Histogram({
      name: 'queue_lag_observation_seconds',
      help: 'Observed queue lag in seconds per queue (SLO-5 queue lag p95)',
      labelNames: ['queue'] as const,
      buckets: [1, 5, 10, 30, 60, 120, 300, 600, 1800],
      registers: [this.registry],
    });

    // SLO: API availability (SLO-1) — current rolling availability ratio (0-1).
    this.sloAvailabilityRatio = new promClient.Gauge({
      name: 'slo_availability_ratio',
      help: 'Rolling API availability ratio (0-1) used to evaluate SLO-1 API availability',
      labelNames: ['window'] as const,
      registers: [this.registry],
    });

    // SLO: Transaction success (SLO-3) — current rolling transaction success ratio (0-1).
    this.sloTransactionSuccessRatio = new promClient.Gauge({
      name: 'slo_transaction_success_ratio',
      help: 'Rolling SEP transaction success ratio (0-1) used to evaluate SLO-3 transaction success',
      labelNames: ['sep', 'asset_code', 'window'] as const,
      registers: [this.registry],
    });

    this.contractPauseTransitionsTotal = new promClient.Counter({
      name: 'anchorpoint_contract_pause_transitions_total',
      help: 'Indexed Soroban contract pause state transitions',
      labelNames: ['contract_id', 'action'] as const,
      registers: [this.registry],
    });

    this.contractPaused = new promClient.Gauge({
      name: 'anchorpoint_contract_paused',
      help: 'Last pause state observed by the Soroban event indexer (1 paused, 0 unpaused)',
      labelNames: ['contract_id'] as const,
      registers: [this.registry],
    });
  }

  /**
   * Record an indexed Soroban contract pause-state transition.
   */
  recordContractPauseTransition(contractId: string, paused: boolean): void {
    const action = paused ? 'paused' : 'unpaused';
    this.contractPauseTransitionsTotal.inc({ contract_id: contractId, action });
    this.contractPaused.set({ contract_id: contractId }, paused ? 1 : 0);
  }

  /**
   * Record SEP transaction event
   */
  incrementSepTransaction(sep: string, assetCode: string, status: string): void {
    this.sepTransactionsTotal.inc({ sep, asset_code: assetCode, status });
  }

  /**
   * Observe SEP transaction duration
   */
  observeSepTransactionDuration(sep: string, operation: string, durationSeconds: number): void {
    this.sepTransactionDuration.observe({ sep, operation }, durationSeconds);
  }

  /**
   * #1600: Record the end-to-end duration of a SEP transaction from creation
   * to a terminal status (completed or error).
   *
   * @param sepType   SEP protocol identifier, e.g. 'sep24', 'sep31'.
   * @param asset     Asset code involved, e.g. 'USDC'.
   * @param status    Terminal status: 'completed' | 'error'.
   * @param durationSeconds  Elapsed seconds from transaction creation to now.
   */
  observeSepTransactionCompletionDuration(
    sepType: string,
    asset: string,
    status: 'completed' | 'error',
    durationSeconds: number,
  ): void {
    this.sepTransactionCompletionDuration.observe({ sep_type: sepType, asset, status }, durationSeconds);
  }

  /**
   * Record KYC verification result
   */
  incrementKycVerification(status: string, provider: string = 'internal'): void {
    this.kycVerificationTotal.inc({ status, provider });
  }

  /**
   * #1342: Record a transaction reconciliation outcome
   */
  incrementTransactionReconciliation(outcome: string): void {
    this.transactionReconciliationTotal.inc({ outcome });
  }

  /**
   * #1330: Observe the duration of a SEP flow request
   */
  observeSepFlowDuration(sep: string, operation: string, status: string, durationSeconds: number): void {
    this.sepFlowDuration.observe({ sep, operation, status }, durationSeconds);
  }

  /**
   * #1521: Increment the per-batch payment operations counter.
   *
   * Using a batch_id label ensures that counters are scoped to the current
   * batch and do not accumulate misleadingly across batches.
   */
  incrementBatchPaymentOperation(batchId: string, assetCode: string, status: string): void {
    this.batchPaymentOperationsTotal.inc({ batch_id: batchId, asset_code: assetCode, status });
  }

  incrementStellarSequenceConflict(flow: string): void {
    this.stellarSequenceConflictsTotal.inc({ flow });
  }

  incrementStellarSubmissionRetry(flow: string, reason: string): void {
    this.stellarSubmissionRetriesTotal.inc({ flow, reason });
  }

  incrementStellarSubmissionUnknown(flow: string): void {
    this.stellarSubmissionUnknownTotal.inc({ flow });
  }

  observeStellarAccountLock(
    outcome: 'acquired' | 'timeout' | 'unavailable' | 'lost',
    waitSeconds?: number
  ): void {
    this.stellarAccountLockTotal.inc({ outcome });
    if (waitSeconds !== undefined) {
      this.stellarAccountLockWaitSeconds.observe({ outcome }, waitSeconds);
    }
  }

  /**
   * #1677: Record a Redis Sentinel failover event.
   */
  incrementRedisFailoverEvent(event: string, oldMaster: string, newMaster: string): void {
    this.redisFailoverEventsTotal.inc({ event, old_master: oldMaster, new_master: newMaster });
  }

  /**
   * #1677: Set the number of clients currently connected to Redis.
   */
  setRedisConnectedClients(count: number): void {
    this.redisConnectedClients.set(count);
  }

  /**
   * Increment the request counter
   */
  incrementRequestCount(method: string, endpoint: string): void {
    this.requestCounter.inc({ method, endpoint });
  }

  /**
   * #1839: Record a rate-limit hit for a route and limit bucket.
   */
  incrementRateLimitHit(route: string, limit: string): void {
    this.rateLimitHitsTotal.inc({ route, limit });
  }

  /**
   * #1839: Record an authentication failure by reason.
   */
  incrementAuthFailure(reason: string): void {
    this.authFailuresTotal.inc({ reason });
  }

  /**
   * #1839: Record a rejected webhook delivery by reason.
   */
  incrementWebhookReject(reason: string): void {
    this.webhookRejectsTotal.inc({ reason });
  }

  /**
   * Record HTTP request with status code
   */
  recordHttpRequest(
    method: string,
    path: string,
    statusCode: number
  ): void {
    this.httpRequestsTotal.inc({
      method,
      path,
      status_code: statusCode,
      status_class: `${Math.floor(statusCode / 100)}xx`,
    });
    if (statusCode >= 400) {
      this.incrementError(statusCode >= 500 ? 'http_5xx' : 'http_4xx', path);
    }
  }

  /**
   * Observe request duration
   */
  observeRequestDuration(method: string, path: string, durationSeconds: number): void {
    this.httpRequestDuration.observe({ method, path }, durationSeconds);
  }

  /**
   * Update active connections count
   */
  setActiveConnections(count: number): void {
    this.activeConnections.set(count);
  }

  /**
   * Track a WebSocket connection opening (+1) or closing (-1)
   */
  incrementWebSocketConnections(): void {
    this.activeWebSockets.inc();
  }

  decrementWebSocketConnections(): void {
    this.activeWebSockets.dec();
  }

  /** Track an SSE stream opening (+1) or closing (-1). */
  incrementSseConnections(): void {
    this.activeSseConnections.inc();
  }

  decrementSseConnections(): void {
    this.activeSseConnections.dec();
  }

  /**
   * Increment error counter
   */
  incrementError(errorType: string, endpoint: string): void {
    this.errorCounter.inc({ error_type: errorType, endpoint });
  }

  /**
   * Observe database query duration
   */
  observeDbQuery(queryType: string, durationSeconds: number): void {
    this.dbQueryDuration.observe({ query_type: queryType }, durationSeconds);
  }

  /**
   * Increment SEP-38 quote request counter
   */
  incrementSep38QuoteRequests(status: string): void {
    this.sep38QuoteRequests.inc({ status });
  }

  /**
   * Observe SEP-38 quote duration
   */
  observeSep38QuoteDuration(status: string, durationSeconds: number): void {
    this.sep38QuoteDuration.observe({ status }, durationSeconds);
  }

  /**
   * #1008: Set the number of active database connections for the given pool.
   */
  setDbConnectionsActive(count: number, pool = 'default'): void {
    this.dbConnectionsActive.set({ pool }, count);
  }

  /**
   * #1008: Set the configured maximum size of the database connection pool.
   */
  setDbConnectionsLimit(limit: number, pool = 'default'): void {
    this.dbConnectionsLimit.set({ pool }, limit);
  }

  /**
   * Set the number of active connections in the database connection pool.
   */
  setDbPoolConnectionsActive(count: number, pool = 'default'): void {
    this.dbPoolConnectionsActive.set({ pool }, count);
  }

  setDbConnectionHealth(healthy: boolean): void {
    this.dbConnectionHealth.set(healthy ? 1 : 0);
  }

  incrementDbReconnect(): void {
    this.dbReconnectTotal.inc();
  }

  incrementDbHealthcheckFailure(): void {
    this.dbHealthcheckFailuresTotal.inc();
  }

  /**
   * #1587: Record whether a Horizon/RPC endpoint is healthy (1) or degraded (0).
   */
  setRpcNodeHealth(provider: 'horizon' | 'soroban-rpc', nodeIndex: number, healthy: boolean): void {
    this.rpcNodeHealth.set({ provider, node_index: String(nodeIndex) }, healthy ? 1 : 0);
  }

  /**
   * #1587: Record a failover from one Horizon/RPC endpoint to another.
   */
  incrementRpcNodeFailover(
    provider: 'horizon' | 'soroban-rpc',
    fromNode: number,
    toNode: number,
    reason: string
  ): void {
    this.rpcNodeFailoverTotal.inc({
      provider,
      from_node: String(fromNode),
      to_node: String(toNode),
      reason,
    });
  }

  /**
   * #1587: Record a background probe confirming an endpoint recovered.
   */
  incrementRpcNodeRecovery(provider: 'horizon' | 'soroban-rpc', nodeIndex: number): void {
    this.rpcNodeRecoveryTotal.inc({ provider, node_index: String(nodeIndex) });
  }

  /**
   * SLO-5: Set the current queue lag (age in seconds of the oldest pending item).
   */
  setQueueLag(queue: string, lagSeconds: number): void {
    this.queueLagSeconds.set({ queue }, lagSeconds);
    this.queueLagObservations.observe({ queue }, lagSeconds);
  }

  /**
   * SLO-1: Set the rolling API availability ratio (0-1) for a given window.
   */
  setSloAvailabilityRatio(window: string, ratio: number): void {
    this.sloAvailabilityRatio.set({ window }, ratio);
  }

  /**
   * SLO-3: Set the rolling SEP transaction success ratio (0-1) for a given window.
   */
  setSloTransactionSuccessRatio(sep: string, assetCode: string, window: string, ratio: number): void {
    this.sloTransactionSuccessRatio.set({ sep, asset_code: assetCode, window }, ratio);
  }

  /**
   * Get the Prometheus metrics registry
   */
  getRegistry(): Registry {
    return this.registry;
  }

  /**
   * Get metrics in Prometheus format
   */
  async getMetrics(): Promise<string> {
    return await this.registry.metrics();
  }

  /**
   * Reset all metrics (useful for testing)
   */
  reset(): void {
    this.registry.resetMetrics();
  }

  /**
   * Record financial reconciliation result for an asset
   */
  incrementFinancialReconciliation(assetCode: string, outcome: 'match' | 'mismatch'): void {
    this.financialReconciliationTotal.inc({ asset_code: assetCode, outcome });
  }

  /**
   * Increment reconciliation mismatch counter (alert metric)
   */
  incrementReconciliationMismatch(count: number = 1): void {
    this.reconciliationMismatchTotal.inc({ asset_code: 'total' }, count);
  }
}

// Export a singleton instance
export const metricsService = new MetricsService();
