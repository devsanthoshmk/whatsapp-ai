import { readFile, writeFile } from 'node:fs/promises';

const core = new URL('./node_modules/baileys-core/dist/index.js', import.meta.url);
const source = await readFile(core, 'utf8');
const original = /var wasmLocations = \{[\s\S]*?var __wasmSimdActive = initializeWasm\(resolveWasm\);/;
const replacement = [
  'import workerWasm from "./wasm/nosimd.wasm";',
  'initSync({ module: workerWasm });',
  'var __wasmSimdActive = false;',
].join('\n');
if (!source.includes(replacement)) {
  if (!original.test(source)) throw new Error('Unexpected baileys-core loader');
  await writeFile(core, source.replace(original, replacement));
}
const client = new URL('./node_modules/baileys/lib/Socket/Client/websocket.js', import.meta.url);
const clientSource = await readFile(client, 'utf8');
await writeFile(client, clientSource.replace(
  "from 'ws'",
  "from '../../../../../worker-websocket.ts'",
));

// Workers' Buffer utf8Write can reject an omitted length at a nonzero offset.
const writer = new URL('./node_modules/protobufjs/src/writer_buffer.js', import.meta.url);
const writerSource = await readFile(writer, 'utf8');
const writeString = 'buf.utf8Write(val, pos);';
const writeUtf8 = 'buf.set(new TextEncoder().encode(val), pos);';
if (!writerSource.includes(writeUtf8)) {
  if (!writerSource.includes(writeString)) throw new Error('Unexpected protobufjs writer');
  await writeFile(writer, writerSource.replace(writeString, writeUtf8));
}
