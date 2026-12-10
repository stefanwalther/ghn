import { describe, expect, test } from "vitest";
import nextConfig from "../../next.config.mjs";

/**
 * Next.js 15's persistent webpack filesystem cache does not reliably invalidate
 * Tailwind CSS v4 (@tailwindcss/postcss) output when globals.css or TSX
 * utility classes change across production builds, serving stale stylesheets
 * alongside fresh JS bundles. Production builds must disable webpack's
 * persistent cache while leaving dev HMR caching untouched.
 */
describe("next.config.mjs webpack cache policy", () => {
  test("disables webpack persistent cache in production builds", () => {
    expect(typeof nextConfig.webpack).toBe("function");
    const prodConfig = { cache: { type: "filesystem" } };
    const result = nextConfig.webpack!(prodConfig, {
      dev: false,
    } as Parameters<NonNullable<typeof nextConfig.webpack>>[1]);
    expect(result.cache).toBe(false);
  });

  test("preserves webpack cache in development builds", () => {
    expect(typeof nextConfig.webpack).toBe("function");
    const devCache = { type: "filesystem" };
    const devConfig = { cache: devCache };
    const result = nextConfig.webpack!(devConfig, {
      dev: true,
    } as Parameters<NonNullable<typeof nextConfig.webpack>>[1]);
    expect(result.cache).toBe(devCache);
  });
});
