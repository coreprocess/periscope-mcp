// Builds the configuration page into one HTML document with everything inside (page/dist/index.html): a host
// shows it in a frame that loads nothing, so scripts and styles cannot be files of their own. Beside it Vite lists
// the packages it built in, with their licence texts; scripts/notices.ts writes them into the notices of the build.
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

export default defineConfig({
    root: import.meta.dirname,
    plugins: [react(), viteSingleFile()],
    build: { outDir: 'dist', emptyOutDir: true, license: { fileName: '.vite/licenses.json' } },
});
