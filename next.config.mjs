/** @type {import('next').NextConfig} */
const nextConfig = {
  devIndicators: {
    position: 'bottom-right',
  },
  webpack(config, { dev }) {
    // Next.js 15's persistent webpack filesystem cache does not reliably
    // invalidate Tailwind CSS v4 (@tailwindcss/postcss) output when
    // globals.css or TSX utility classes change across production builds,
    // emitting stale stylesheets alongside fresh JS bundles.
    if (!dev) {
      config.cache = false;
    }
    return config;
  },
};

export default nextConfig;
