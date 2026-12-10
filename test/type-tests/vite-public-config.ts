import type { ConfigInput } from "../../src";

export const config = {
    browsers: { chrome: { desiredCapabilities: { browserName: "chrome" } } },
    system: {
        testRunEnv: [
            "browser",
            {
                viteConfig(env): { mode: string } {
                    const mode: string = env.mode;
                    // @ts-expect-error ConfigEnv must not degrade to any
                    void env.notAViteProperty;
                    return { mode };
                },
            },
        ],
    },
} satisfies ConfigInput;
