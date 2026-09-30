// Parameter Store's fixed per-worker slot and the durable lease must accept
// the same identities, before an attempt can be reserved.
export function requireReusableWorkerId(workerId: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(workerId)) {
    throw new Error("Invalid reusable worker ID");
  }
}
