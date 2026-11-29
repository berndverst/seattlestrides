import { copyFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.argv[2] ?? 'dist';
copyFileSync('LICENSE', join(root, 'LICENSE'));
const packages = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages;
const output = ['Seattle Stride - notices for bundled JavaScript dependencies'];
for (const [location, spec] of Object.entries(packages)) {
  if (!location || spec.dev) continue;
  const meta = JSON.parse(readFileSync(join(location, 'package.json'), 'utf8'));
  const licenses = readdirSync(location).filter((entry) => /^(?:licen[sc]e|copying|notice)(?:\.|$)/i.test(entry));
  const notices = licenses.map((name) => readFileSync(join(location, name), 'utf8').trim());
  if (!notices.length && meta.name === 'murmurhash-js') {
    const readme = readFileSync(join(location, 'README.md'), 'utf8');
    const notice = readme.split('## License (MIT)')[1]?.trim();
    if (notice) notices.push(notice);
  }
  if (!notices.length) throw Error(`Missing distributable license notice for ${meta.name} ${meta.version}`);
  output.push(`${meta.name} ${meta.version} - ${meta.license}\n\n${notices.join('\n\n')}`);
}
writeFileSync(join(root, 'third-party-notices.txt'), output.join('\n\n---\n\n') + '\n');
