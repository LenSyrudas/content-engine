import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadWorkflowTemplate, ltxFramesForSeconds, renderAceStepScore, renderLtx25Dfr, renderLtx25Flf2v, renderLtx25I2v, renderLtx25T2v, renderZImageTurbo, workflowLinks } from '../server/workflows.mjs';

test('v4 workflow templates are valid API graphs with every link pointing at a real node', async () => {
  for (const name of ['z-image-turbo', 'ltx-2.5-t2v', 'ltx-2.5-i2v', 'ltx-2.5-flf2v', 'ltx-2.5-dfr', 'ace-step-1.5']) {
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
  assert.equal(rendered.graph['33'].class_type, 'ResizeImageMaskNode');
  assert.equal(rendered.graph['33'].inputs.resize_type, 'scale longer dimension');
  assert.equal(rendered.graph['33'].inputs['resize_type.longer_size'], 1536);
  assert.equal(rendered.graph['33'].inputs.scale_method, 'lanczos');
  assert.deepEqual(rendered.graph['33'].inputs.input, ['8', 0]);
  assert.equal(rendered.graph['34'].class_type, 'LTXVPreprocess');
  assert.equal(rendered.graph['34'].inputs.img_compression, 18);
  assert.deepEqual(rendered.graph['34'].inputs.image, ['33', 0]);
  assert.equal(rendered.graph['10'].class_type, 'LTXVImgToVideoInplace');
  assert.equal(rendered.graph['10'].inputs.strength, 0.65);
  assert.deepEqual(rendered.graph['10'].inputs.image, ['34', 0]);
  assert.equal(rendered.graph['21'].class_type, 'LTXVImgToVideoInplace');
  assert.equal(rendered.graph['21'].inputs.strength, 1);
  assert.deepEqual(rendered.graph['21'].inputs.image, ['34', 0]);
  assert.deepEqual(rendered.graph['21'].inputs.latent, ['20', 0]);
  assert.equal(rendered.graph['18'].class_type, 'LTXVSeparateAVLatent');
  assert.equal(rendered.graph['31'].class_type, 'CreateVideo');
  assert.equal(rendered.graph['32'].class_type, 'SaveVideo');
  await assert.rejects(renderLtx25I2v({ prompt: 'x' }), /image filename/i);
});

test('LTX-2.5 FLF2V renders the single-stage double-guide graph', async () => {
  const rendered = await renderLtx25Flf2v({ prompt: 'The keeper raises the lantern', firstImageName: 'first.png', lastImageName: 'last.png', width: 1024, height: 576, seconds: 5, seed: 4, firstGuideStrength: 0.7, lastGuideStrength: 0.6 });
  assert.equal(rendered.outputNodeId, '25');
  assert.equal(rendered.frames, 121);
  assert.equal(rendered.outputWidth, 1024);
  assert.equal(rendered.outputHeight, 576);
  assert.equal(rendered.graph['8'].inputs.image, 'first.png');
  assert.equal(rendered.graph['9'].inputs.image, 'last.png');
  assert.equal(rendered.graph['10'].inputs.width, 1024);
  assert.equal(rendered.graph['10'].inputs.length, 121);
  assert.equal(rendered.graph['26'].class_type, 'ResizeImageMaskNode');
  assert.equal(rendered.graph['26'].inputs.resize_type, 'scale dimensions');
  assert.equal(rendered.graph['26'].inputs['resize_type.width'], 1024);
  assert.equal(rendered.graph['26'].inputs['resize_type.height'], 576);
  assert.equal(rendered.graph['26'].inputs['resize_type.crop'], 'center');
  assert.equal(rendered.graph['26'].inputs.scale_method, 'nearest-exact');
  assert.deepEqual(rendered.graph['27'].inputs.input, ['9', 0]);
  assert.equal(rendered.graph['28'].class_type, 'LTXVPreprocess');
  assert.deepEqual(rendered.graph['28'].inputs.image, ['26', 0]);
  assert.deepEqual(rendered.graph['29'].inputs.image, ['27', 0]);
  assert.equal(rendered.graph['11'].class_type, 'LTXVAddGuide');
  assert.equal(rendered.graph['11'].inputs.frame_idx, 0);
  assert.equal(rendered.graph['11'].inputs.strength, 0.7);
  assert.deepEqual(rendered.graph['11'].inputs.image, ['28', 0]);
  assert.equal(rendered.graph['12'].class_type, 'LTXVAddGuide');
  assert.equal(rendered.graph['12'].inputs.frame_idx, -1);
  assert.equal(rendered.graph['12'].inputs.strength, 0.6);
  assert.deepEqual(rendered.graph['12'].inputs.image, ['29', 0]);
  assert.deepEqual(rendered.graph['12'].inputs.positive, ['11', 0]);
  assert.equal(rendered.graph['16'].class_type, 'SamplerEulerAncestral');
  assert.deepEqual(rendered.graph['19'].inputs.latent_image, ['14', 0]);
  assert.deepEqual(rendered.graph['20'].inputs.av_latent, ['19', 1]);
  assert.equal(rendered.graph['21'].class_type, 'LTXVCropGuides');
  assert.deepEqual(rendered.graph['22'].inputs.samples, ['21', 2]);
  assert.equal(rendered.graph['25'].class_type, 'SaveVideo');
  await assert.rejects(renderLtx25Flf2v({ prompt: 'x', firstImageName: 'a.png' }), /First and last input image/i);
});

test('LTX-2.5 DFR renders the three-stage detailing graph with optional temporal x2', async () => {
  const base = await renderLtx25Dfr({ prompt: 'The lighthouse keeper looks up as the beam sweeps past', imageName: 'first.png', seconds: 5, seed: 8 });
  assert.equal(base.outputNodeId, '93');
  assert.equal(base.outputWidth, 1280);
  assert.equal(base.outputHeight, 704);
  assert.equal(base.frames, 121);
  assert.equal(base.outputFrames, 121);
  assert.equal(base.fps, 24);
  assert.equal(base.graph['2'].class_type, 'LoraLoaderModelOnly');
  assert.equal(base.graph['2'].inputs.lora_name, 'ltx-2.5-22b-ic-lora-pixel-spatial-upscaler-x2-1.0.safetensors');
  assert.equal(base.graph['5'].inputs.vae_name, 'ltx-2.5-video-vae-bf16.safetensors');
  assert.equal(base.graph['12'].inputs['resize_type.width'], 1280);
  assert.equal(base.graph['13'].inputs.resize_type, 'scale by multiplier');
  assert.equal(base.graph['13'].inputs['resize_type.multiplier'], 0.25);
  assert.equal(base.graph['15'].inputs.width, 640);
  assert.equal(base.graph['15'].inputs.height, 352);
  assert.equal(base.graph['15'].inputs.length, 121);
  assert.equal(base.graph['18'].class_type, 'LTXVAddGeneratedKeyframes');
  assert.equal(base.graph['18'].inputs.interval_frames, 24);
  assert.equal(base.graph['23'].inputs.model[0], '1', 'stage 1 samples with the base model, before the IC-LoRA');
  assert.equal(base.graph['31'].class_type, 'LTXVAddLatentGuide');
  assert.deepEqual(base.graph['31'].inputs.guiding_latent, ['26', 2]);
  assert.equal(base.graph['34'].inputs.model[0], '2', 'stage 2 samples with the IC-LoRA-patched model');
  assert.equal(base.graph['36'].inputs.sigmas, '0.909375, 0.725, 0.421875, 0.0');
  assert.deepEqual(base.graph['90'].inputs.samples, ['40', 2], 'without temporal upscale the output decodes stage 2');
  assert.equal(base.graph['92'].inputs.fps, 24);
  assert.equal(base.graph['7'], undefined);
  assert.equal(base.graph['41'], undefined);
  assert.equal(base.graph['43'], undefined);

  const temporal = await renderLtx25Dfr({ prompt: 'The keeper opens the door', imageName: 'first.png', seconds: 5, seed: 8, temporalUpscale: true });
  assert.equal(temporal.outputFrames, 241);
  assert.equal(temporal.fps, 48);
  assert.equal(temporal.graph['41'].class_type, 'LTXVLatentUpsampler');
  assert.equal(temporal.graph['43'].class_type, 'LTXVGeneratedKeyframesToGuides');
  assert.equal(temporal.graph['43'].inputs.strength, 0.95);
  assert.equal(temporal.graph['44'].inputs.latent[0], '43');
  assert.equal(temporal.graph['45'].class_type, 'LTXVFreezeLatent');
  assert.equal(temporal.graph['47'].inputs.frame_rate, 48);
  assert.equal(temporal.graph['51'].inputs.sigmas, '0.975, 0.909375, 0.725, 0.421875, 0.0');
  assert.deepEqual(temporal.graph['90'].inputs.samples, ['55', 2]);
  assert.equal(temporal.graph['92'].inputs.fps, 48);
  await assert.rejects(renderLtx25Dfr({ prompt: 'x', imageName: 'a.png', width: 1000 }), /multiple of 64/);
  await assert.rejects(renderLtx25Dfr({ prompt: 'x' }), /image filename/i);
});

test('ACE-Step 1.5 renders the native instrumental score graph', async () => {
  const rendered = await renderAceStepScore({ tags: 'minimal atmospheric score, low strings, soft piano, 80 bpm', seconds: 20, seed: 11, bpm: 80, keyscale: 'D minor', filenamePrefix: 'v4/score' });
  assert.equal(rendered.outputNodeId, '10');
  assert.equal(rendered.seconds, 20);
  assert.equal(rendered.graph['1'].inputs.unet_name, 'acestep_v1.5_turbo.safetensors');
  assert.deepEqual(rendered.graph['2'].inputs, { clip_name1: 'qwen_0.6b_ace15.safetensors', clip_name2: 'qwen_1.7b_ace15.safetensors', type: 'ace', device: 'default' });
  assert.equal(rendered.graph['3'].inputs.vae_name, 'ace_1.5_vae.safetensors');
  assert.equal(rendered.graph['4'].inputs.shift, 3);
  assert.equal(rendered.graph['5'].class_type, 'TextEncodeAceStepAudio1.5');
  assert.equal(rendered.graph['5'].inputs.tags, 'minimal atmospheric score, low strings, soft piano, 80 bpm');
  assert.equal(rendered.graph['5'].inputs.lyrics, '');
  assert.equal(rendered.graph['5'].inputs.duration, 20);
  assert.equal(rendered.graph['5'].inputs.bpm, 80);
  assert.equal(rendered.graph['5'].inputs.seed, 11);
  assert.equal(rendered.graph['5'].inputs.keyscale, 'D minor');
  assert.deepEqual(rendered.graph['6'].inputs.conditioning, ['5', 0]);
  assert.deepEqual(rendered.graph['7'].inputs, { seconds: 20, batch_size: 1 });
  assert.deepEqual(rendered.graph['8'].inputs, { model: ['4', 0], positive: ['5', 0], negative: ['6', 0], latent_image: ['7', 0], seed: 11, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1 });
  assert.deepEqual(rendered.graph['9'].inputs, { samples: ['8', 0], vae: ['3', 0] });
  assert.deepEqual(rendered.graph['10'].inputs, { audio: ['9', 0], filename_prefix: 'v4/score', format: 'flac' });
  await assert.rejects(renderAceStepScore({ tags: '  ' }), /Music tags are required/);
  await assert.rejects(renderAceStepScore({ tags: 'ambient', seconds: 2 }), /between 5 and 300/);
  await assert.rejects(renderAceStepScore({ tags: 'ambient', timesignature: '5' }), /timesignature/);
});
