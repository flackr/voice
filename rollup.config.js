import typescript from '@rollup/plugin-typescript';
import terser from '@rollup/plugin-terser';
import copy from 'rollup-plugin-copy';

export default [
  {
    input: './src/main.ts',
    output: {
      file: './dist/app.min.js',
      format: 'iife',
      name: 'voiceApp',
      sourcemap: true,
    },
    plugins: [
      typescript(),
      terser(),
      copy({
        targets: [
          { src: 'public/index.html', dest: 'dist' },
          { src: 'public/manifest.json', dest: 'dist' },
          { src: 'public/sw.js', dest: 'dist' },
          { src: 'public/css/style.css', dest: 'dist/css' },
          { src: 'public/icons/*', dest: 'dist/icons' },
        ],
      }),
    ],
  },
];
