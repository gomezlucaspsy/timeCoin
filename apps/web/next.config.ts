import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    serverActions: {
      // Publicar un artículo sube hasta 6 fotos en el mismo request (6 x 5MB + overhead del form).
      bodySizeLimit: "32mb",
    },
  },
};

export default nextConfig;
