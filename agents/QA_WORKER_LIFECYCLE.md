# QA worker: stopped → working → stopped

Remote QA has one lifecycle for both conversations and structured QA. There is no
warm/one-shot mode selection. A single native supervisor may serve consecutive
invocations during the idle window; the coordinator owns EC2 stop/start.

## Configuration

Set this on the **coordinator**, not the worker or agent role:

```dotenv
FACTORY_QA_WORKER_IDLE_TIMEOUT_MS=120000
```

The default is two minutes. The value must be a nonnegative safe integer in
milliseconds; `0` requests stopping immediately after cleanup when no QA work is
pending. Empty, negative, fractional and infinite values are rejected. The timeout
cannot disable stopping. Changing it requires a coordinator restart.

## Lifecycle and safety

1. Reserve the durable invocation, publish its private mailbox, then start the
   existing EC2 instance if stopped.
2. Run QA or a conversation. Preserve the thread checkpoint before accepting
   cleanup; clear the mailbox and release the invocation.
3. Wait for the configured idle window, measured from that durable release time.
   Queued QA and pending QA Slack work prevent shutdown.
4. Verify the acknowledged inactive mailbox and atomically claim `stopping` in
   SQLite. New work cannot reserve the host during shutdown.
5. Send one graceful EC2 `StopInstances`. Observe the same instance until it is
   actually stopped, then release the slot to `stopped`. A conversation arriving
   during shutdown waits for that handoff; queued tasks remain queued.
6. New work starts the same instance. Installed software and EBS data remain.

Idle, starting and stopping are internal lifecycle states, not alternative
always-on policies. The coordinator's existing reconciliation loop checks the
deadline, so shutdown is requested on the next cycle after it expires.

The idle timestamp survives coordinator restarts. A restarted coordinator
observes an existing shutdown claim without replaying `StopInstances`. Unknown
stop outcomes quarantine the host; failed read-only observations keep it held.
Neither path risks admitting work onto an uncertain host.

Every invocation must receive a worker boot acknowledgement within five minutes
of reservation. If the resident supervisor died or startup failed, the coordinator
quarantines that invocation and settles its caller instead of hanging forever.
It never restarts or replays an uncertain invocation automatically.

EC2 compute is billed during the idle window and until the instance reaches
stopped. EBS and other retained chargeable resources remain billed afterward.
This uses stop/start, not hibernation, and does not erase conversation checkpoints.

## Deployment

Migration `030_qa_idle_stop.sql` permits a clean worker with no invocation to own
the internal `stopping` state. It preserves existing rows and captured agent
configurations. Use the explicit guarded migration rollout described in
[coordinator deployment](coordinator-deployment.md); ordinary schema-identical
replacement is not a migration override.
