// The dashboard bundle contains these packages, so their notices ship next to it.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const BUNDLED = [
  'react',
  'react-dom',
  'scheduler',
  'lucide-react',
  'zod',
  '@fontsource/ibm-plex-sans',
  '@fontsource/ibm-plex-mono',
];

const notices = BUNDLED.map((name) => {
  const root = new URL(`../node_modules/${name}/`, import.meta.url);
  const { version, license } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const file = readdirSync(root).find((entry) => /^licen[cs]e/i.test(entry));
  if (!file) throw new Error(`${name} has no license file`);
  return `${name} ${version} (${license})\n\n${readFileSync(new URL(file, root), 'utf8').trim()}\n`;
});
writeFileSync(
  new URL('../dist/THIRD_PARTY_LICENSES.txt', import.meta.url),
  notices.join(`\n${'-'.repeat(72)}\n\n`),
);
