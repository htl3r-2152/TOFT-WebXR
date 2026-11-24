import { defineConfig } from "vite";
import basicSsl from "@vitejs/plugin-basic-ssl";

export default defineConfig({
  base: process.env.BASE_PATH ?? "/",
  plugins: [basicSsl()],
  server: {
    host: true,
    port: 3000,
  },
  resolve: {
    tsconfigPaths: true,
  },
});
