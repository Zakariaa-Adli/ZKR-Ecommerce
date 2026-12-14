import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "ZKR Store",
    short_name: "ZKR",
    description:
      "Curated technology, audio, home, and everyday lifestyle essentials.",
    start_url: "/",
    display: "standalone",
    background_color: "#FAF8F5",
    theme_color: "#161C24",
    icons: [
      {
        src: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
      },
    ],
  };
}
