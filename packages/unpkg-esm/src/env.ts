import type { ShieldKV } from "unpkg-worker";

export interface Env {
  FILES_ORIGIN: string;
  MODE: "development" | "production" | "staging" | "test";
  ORIGIN: string;
  WWW_ORIGIN: string;
  // Shield rules KV (same namespace/key as www). Optional: unset means
  // no Shield enforcement on this surface (fail-open).
  SHIELD_RULES?: ShieldKV;
}
