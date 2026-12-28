import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadWorkflowTemplate, ltxFramesForSeconds, renderLtx25I2v, renderLtx25T2v, renderZImageTurbo, workflowLinks } from '../server/workflows.mjs';

test('v4 workflow templates are valid API graphs with every link pointing at a real node', async () => {
  for (const name of ['z-image-turbo', 'ltx-2.5-t2v', 'ltx-2.5-i2v']) {
    const graph = await loadWorkflowTemplate(name);
    const ids = new Set(Object.keys(graph));
    assert.ok(ids.size > 5, `${name} should contain a full graph`);
    for (const link of workflowLinks(graph)) {
      assert.ok(ids.has(link.from), `${name}: ${link.to}.${link.input} links from missing node ${link.from}`);
      assert.ok(ids.has(link.to));
    }
    for (const [id, node] of Object.entries(graph)) {
      assert.equal(typeof node.class_type, 'string');
      assert.ok(node.inputs && typeof node.inputs === 'object', `${name} node ${id} missing inputs`);
    }
  }
});

test('Z-Image-Turbo renders an 8-step native graph with typed numeric widgets', async () => {
  const rendered = await renderZImageTurbo({ prompt: 'A realistic portrait, natural skin', width: 1024, height: 1280, seed: 7, filenamePrefix: 'v4/still' });
  assert.equal(rendered.outputNodeId, '10');
  assert.equal(rendered.graph['6'].inputs.width, 1024);
  assert.equal(rendered.graph['6'].inputs.height, 1280);
  assert.equal(rendered.graph['4'].inputs.text, 'A realistic portrait, natural skin');
  assert.equal(rendered.graph['8'].inputs.seed, 7);
  assert.deepEqual(rendered.graph['8'].inputs, {
    model: ['7', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
    seed: 7, steps: 8, cfg: 1, sampler_name: 'res_multistep', scheduler: 'simple', denoise: 1,
  });
  assert.equal(rendered.graph['10'].inputs.filename_prefix, 'v4/still');
  await assert.rejects(renderZImageTurbo({ prompt: '' }), /prompt is required/i);
  await assert.rejects(renderZImageTurbo({ prompt: 'x', width: 1023 }), /multiple of 16/);
});

test('LTX-2.5 T2V renders the native two-stage audio-video graph on the 8n+1 frame grid', async () => {
  assert.equal(ltxFramesForSeconds(5), 121);
  assert.equal(ltxFramesForSeconds(10), 241);
  const rendered = await renderLtx25T2v({ prompt: 'A realistic cinematic shot of a lighthouse in a storm', seconds: 5, seed: 11, filenamePrefix: 'v4/shot' });
  assert.equal(rendered.frames, 121);
  assert.equal(rendered.outputWidth, 1280);
  assert.equal(rendered.outputHeight, 704);
  assert.equal(rendered.graph['8'].inputs.width, 640);
  assert.equal(rendered.graph['8'].inputs.height, 352);
  assert.equal(rendered.graph['8'].inputs.length, 121);
  assert.equal(rendered.graph['9'].inputs.frames_number, 121);
  assert.equal(rendered.graph['9'].inputs.frame_rate, 24);
  assert.equal(rendered.graph['10'].class_type, 'LTXVConcatAVLatent');
  assert.equal(rendered.graph['18'].class_type, 'LTXVLatentUpsampler');
  assert.equal(rendered.graph['26'].class_type, 'VAEDecodeTiled');
  assert.equal(rendered.graph['27'].class_type, 'LTXVAudioVAEDecode');
  assert.equal(rendered.graph['28'].inputs.audio[0], '27');
  assert.equal(rendered.graph['29'].class_type, 'SaveVideo');
  assert.equal(rendered.graph['11'].inputs.noise_seed, 11);
  assert.equal(rendered.graph['20'].inputs.noise_seed, 11);
  assert.match(rendered.graph['13'].inputs.sigmas, /^1\.0, 0\.99375/);
  assert.match(rendered.graph['22'].inputs.sigmas, /^0\.85, 0\.7250/);
  await assert.rejects(renderLtx25T2v({ prompt: 'x', seconds: 16 }), /between 1 and 15/);
});

test('LTX-2.5 I2V renders the image-conditioned two-stage graph with first-frame conditioning', async () => {
  const rendered = await renderLtx25I2v({ prompt: 'The lighthouse beam sweeps across the storm', imageName: 'scene-keyframe.png', seconds: 5, seed: 9, firstFrameStrength: 0.65 });
  assert.equal(rendered.outputNodeId, '32');
  assert.equal(rendered.outputWidth, 1280);
  assert.equal(rendered.outputHeight, 704);
  assert.equal(rendered.frames, 121);
  assert.equal(rendered.graph['8'].class_type, 'LoadImage');
  assert.equal(rendered.graph['8'].inputs.image, 'scene-keyframe.png');
  assert.equal(rendered.graph['10'].class_type, 'LTXVImgToVideoInplace');
  assert.equal(rendered.graph['10'].inputs.strength, 0.65);
  assert.deepEqual(rendered.graph['10'].inputs.image, ['8', 0]);
  assert.equal(rendered.graph['21'].class_type, 'LTXVImgToVideoInplace');
  assert.equal(rendered.graph['21'].inputs.strength, 1);
  assert.deepEqual(rendered.graph['21'].inputs.latent, ['20', 0]);
  assert.equal(rendered.graph['18'].class_type, 'LTXVSeparateAVLatent');
  assert.equal(rendered.graph['31'].class_type, 'CreateVideo');
  assert.equal(rendered.graph['32'].class_type, 'SaveVideo');
  await assert.rejects(renderLtx25I2v({ prompt: 'x' }), /image filename/i);
});
