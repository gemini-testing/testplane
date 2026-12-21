// Use Vite's ESM declarations even when Testplane is consumed from CommonJS.
import type { ConfigEnv, UserConfig } from "vite";

declare module "./types.js" {
    interface BrowserTestRunEnvOptions {
        /**
         * Vite configuration
         */
        viteConfig?: string | UserConfig | ((env: ConfigEnv) => UserConfig | Promise<UserConfig>);
    }
}
