// Preloaded (`node --import`) into a child that runs bin/luna-tools.mjs: puts the stand-in for
// LUNA there. LUNA_TOOLS_STUB holds the options of makeRenderStub() as JSON, and the files the
// child writes when its export starts (`exportFile`) and, with the exit code, when it ends (`exitFile`).
import { writeFileSync } from 'node:fs';
import { installStub } from './stub-luna.mjs';
import { makeRenderStub } from './stub-render.mjs';

const { exportFile, exitFile, ...options } = JSON.parse(process.env.LUNA_TOOLS_STUB);
installStub(makeRenderStub({ ...options, onExport: () => writeFileSync(exportFile, '') }).luna);
process.on('exit', (code) => writeFileSync(exitFile, String(code)));
