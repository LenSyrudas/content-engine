import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { renderLtx25I2v, renderZImageTurbo } from './workflows.mjs';

export function outputFilesFromRecord(record) {
  const files = [];
  const walk = (value) => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return; }
    if (!value || typeof value !== 'object') return;
    if (typeof value.filename === 'string' && typeof value.type === 'string') { files.push({ filename: value.filename, subfolder: String(value.subfolder || ''), type: value.type }); return; }
    for (const item of Object.values(value)) walk(item);
  };
  walk(record?.outputs || {});
  return files;
}

export function outputFilePath(outputDir, file) {
  return path.resolve(outputDir, file.subfolder || '', file.filename);
}

/**
 * Z-Image-Turbo keyframe → copy into the engine input folder → LTX-2.5 image-to-video shot with
 * native audio. This is the first scene primitive of the v4 movie pipeline.
 */
export async function runKeyframeToShot({ supervisor, store, keyframe, shot, onStage }) {
  if (!(await store.packInstalled('z-image-turbo'))) throw new Error('Install the z-image-turbo model pack first.');
  if (!(await store.packInstalled('ltx-2.5'))) throw new Error('Install the ltx-2.5 model pack first.');
  await supervisor.start();
  const engine = supervisor.state();
  if (!engine.inputDir || !engine.outputDir) throw new Error('The engine supervisor did not report its workspace folders.');

  onStage?.({ stage: 'keyframe', message: 'Generating keyframe with Z-Image-Turbo…' });
  const keyframeStarted = Date.now();
  const renderedKeyframe = await renderZImageTurbo(keyframe);
  const keyframeResult = await supervisor.runPrompt(renderedKeyframe.graph, { timeoutMs: 10 * 60 * 1000 });
  const keyframeFiles = outputFilesFromRecord(keyframeResult.record);
  const keyframeFile = keyframeFiles.find((file) => /\.(png|jpe?g|webp)$/i.test(file.filename));
  if (!keyframeFile) throw new Error(`Z-Image-Turbo finished without an image output: ${JSON.stringify(keyframeFiles)}`);
  const keyframePath = outputFilePath(engine.outputDir, keyframeFile);

  const inputName = `v4-scene-${Date.now()}-${Math.round(Math.random() * 1e6)}.png`;
  await mkdir(engine.inputDir, { recursive: true });
  await copyFile(keyframePath, path.join(engine.inputDir, inputName));

  onStage?.({ stage: 'shot', message: 'Generating LTX-2.5 image-to-video shot with native audio…' });
  const shotStarted = Date.now();
  const renderedShot = await renderLtx25I2v({ ...shot, imageName: inputName });
  const shotResult = await supervisor.runPrompt(renderedShot.graph, { timeoutMs: 30 * 60 * 1000 });
  const shotFiles = outputFilesFromRecord(shotResult.record);
  return {
    keyframe: { promptId: keyframeResult.promptId, files: keyframeFiles, path: keyframePath, ms: Date.now() - keyframeStarted },
    shot: {
      promptId: shotResult.promptId, files: shotFiles, width: renderedShot.outputWidth, height: renderedShot.outputHeight,
      frames: renderedShot.frames, ms: Date.now() - shotStarted,
    },
  };
}
