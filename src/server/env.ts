import type { AppStore } from './app-store'
import type { Registry } from './registry'

/** Bindings and variables of the server. They are declared in wrangler.jsonc. */
export type Env = {
  /** Starts Dynamic Workers. */
  LOADER: WorkerLoader
  /** One AppStore per app, addressed by the app name. */
  APPS: DurableObjectNamespace<AppStore>
  /** The single Registry, addressed as "global". */
  REGISTRY: DurableObjectNamespace<Registry>
  /** The secret that the CLI must send. Set it with `wrangler secret put DEPLOY_TOKEN`. */
  DEPLOY_TOKEN?: string
  /** Apps are served at `<name>.<BASE_DOMAIN>`. Without it, only at `/~<name>/`. */
  BASE_DOMAIN?: string
  /** The time zone of Perl's localtime(), like "+09:00". UTC without it. */
  UTC_OFFSET?: string
}
