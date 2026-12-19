import { defineConfig } from 'vite';

// GitHub Pages adresi: https://<kullanıcı>.github.io/hydron-navigation/
export default defineConfig({
  base: process.env.BASE_PATH || '/',
});
