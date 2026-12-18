import comfy.utils
import torch
from comfy_api.latest import ComfyExtension, io


def prepare_vae_cpu(vae):
    device = torch.device("cpu")
    vae.device = device
    vae.output_device = device
    vae.vae_dtype = torch.float32
    vae.patcher.load_device = device
    vae.patcher.offload_device = device
    vae.first_stage_model.to(device=device, dtype=torch.float32)
    return device


class ContentEngineLTXVDecodeCPU(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ContentEngineLTXVDecodeCPU",
            display_name="LTX Video Decode (CPU compatibility)",
            category="latent/video/ltxv",
            description="Decodes LTX video latents on CPU for DirectML backends without 5D tensor support.",
            inputs=[io.Vae.Input("vae"), io.Latent.Input("samples")],
            outputs=[io.Image.Output(display_name="images")],
        )

    @classmethod
    def execute(cls, vae, samples) -> io.NodeOutput:
        device = prepare_vae_cpu(vae)
        latents = samples["samples"].detach().to(device=device, dtype=torch.float32)
        decoded = vae.first_stage_model.decode(latents).float()
        images = vae.process_output(decoded).movedim(1, -1).squeeze(0).contiguous()
        return io.NodeOutput(images)


def encode_reference_cpu(vae, image, width, height):
    device = prepare_vae_cpu(vae)
    pixels = comfy.utils.common_upscale(image.movedim(-1, 1), width, height, "bilinear", "center").movedim(1, -1)
    encode_pixels = pixels[:, :, :, :3]
    pixel_samples = vae.vae_encode_crop_pixels(encode_pixels).movedim(-1, 1)
    if vae.latent_dim == 3 and pixel_samples.ndim < 5:
        pixel_samples = pixel_samples.movedim(1, 0).unsqueeze(0)
    pixels_in = vae.process_input(pixel_samples).to(device=device, dtype=torch.float32)
    return vae.first_stage_model.encode(pixels_in).float()


def reference_latent(encoded, width, height, length, batch_size, strength):
    device = torch.device("cpu")
    latent = torch.zeros(
        [batch_size, encoded.shape[1], ((length - 1) // 8) + 1, height // 32, width // 32],
        device=device, dtype=encoded.dtype,
    )
    latent[:, :, :encoded.shape[2]] = encoded
    noise_mask = torch.ones((batch_size, 1, latent.shape[2], 1, 1), dtype=torch.float32, device=device)
    noise_mask[:, :, :encoded.shape[2]] = 1.0 - strength
    return {"samples": latent, "noise_mask": noise_mask}


def reference_output(positive, negative, encoded, width, height, length, batch_size, strength):
    return io.NodeOutput(positive, negative, reference_latent(encoded, width, height, length, batch_size, strength))


def reference_inputs():
    return [
        io.Conditioning.Input("positive"), io.Conditioning.Input("negative"),
        io.Vae.Input("vae"), io.Image.Input("image"),
        io.Int.Input("width", default=768, min=64, max=16384, step=32),
        io.Int.Input("height", default=512, min=64, max=16384, step=32),
        io.Int.Input("length", default=97, min=9, max=16384, step=8),
        io.Int.Input("batch_size", default=1, min=1, max=4096),
        io.Float.Input("strength", default=1.0, min=0.0, max=1.0, step=0.01),
    ]


def reference_outputs():
    return [
        io.Conditioning.Output(display_name="positive"),
        io.Conditioning.Output(display_name="negative"),
        io.Latent.Output(display_name="latent"),
    ]


class ContentEngineLTXVImgToVideoCPU(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ContentEngineLTXVImgToVideoCPU",
            display_name="LTX Image to Video (CPU reference compatibility)",
            category="conditioning/video_models",
            description="Encodes an LTX reference frame on CPU for DirectML backends without 5D tensor support.",
            inputs=reference_inputs(), outputs=reference_outputs(),
        )

    @classmethod
    def execute(cls, positive, negative, vae, image, width, height, length, batch_size, strength) -> io.NodeOutput:
        encoded = encode_reference_cpu(vae, image, width, height)
        return reference_output(positive, negative, encoded, width, height, length, batch_size, strength)


class ContentEngineLTXVMultiReferenceCPU(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ContentEngineLTXVMultiReferenceCPU",
            display_name="LTX Multi-Reference (CPU subject anchor compatibility)",
            category="conditioning/video_models",
            description="Blends immediate and persistent subject-anchor latents on CPU. This is approximate conditioning, not an identity guarantee.",
            inputs=[
                *reference_inputs()[:4],
                io.Image.Input("subject_anchor"),
                *reference_inputs()[4:],
                io.Float.Input("subject_anchor_strength", default=0.20, min=0.0, max=1.0, step=0.01),
            ],
            outputs=reference_outputs(),
        )

    @classmethod
    def execute(cls, positive, negative, vae, image, subject_anchor, width, height, length, batch_size, strength, subject_anchor_strength) -> io.NodeOutput:
        immediate = encode_reference_cpu(vae, image, width, height)
        anchor = encode_reference_cpu(vae, subject_anchor, width, height)
        encoded = (1.0 - subject_anchor_strength) * immediate + subject_anchor_strength * anchor
        return reference_output(positive, negative, encoded, width, height, length, batch_size, strength)


class ContentEngineLTXVStructureGuideCPU(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ContentEngineLTXVStructureGuideCPU",
            display_name="LTX Structure Guides (CPU multi-reference)",
            category="conditioning/video_models",
            description="Keeps start, optional midpoint and end references as separate native LTX keyframes instead of averaging their latents.",
            inputs=[
                *reference_inputs()[:4],
                io.Image.Input("subject_anchor"),
                *reference_inputs()[4:],
                io.Float.Input("subject_anchor_strength", default=0.20, min=0.0, max=1.0, step=0.01),
                io.Image.Input("midpoint", optional=True),
                io.Float.Input("midpoint_strength", default=1.0, min=0.0, max=1.0, step=0.01),
                io.Int.Input("midpoint_frame", default=60, min=1, max=16383, step=1),
            ],
            outputs=reference_outputs(),
        )

    @classmethod
    def execute(cls, positive, negative, vae, image, subject_anchor, width, height, length, batch_size, strength, subject_anchor_strength, midpoint=None, midpoint_strength=1.0, midpoint_frame=60) -> io.NodeOutput:
        from comfy_extras.nodes_lt import LTXVAddGuide

        immediate = encode_reference_cpu(vae, image, width, height)
        anchor = encode_reference_cpu(vae, subject_anchor, width, height)
        latent = reference_latent(immediate, width, height, length, batch_size, strength)
        samples = latent["samples"]
        noise_mask = latent["noise_mask"]
        if midpoint is not None:
            middle = encode_reference_cpu(vae, midpoint, width, height)
            positive, negative, samples, noise_mask = LTXVAddGuide().append_keyframe(
                positive, negative, midpoint_frame, samples, noise_mask,
                middle, midpoint_strength, vae.downscale_index_formula,
            )
        positive, negative, samples, noise_mask = LTXVAddGuide().append_keyframe(
            positive, negative, length - 1, samples, noise_mask,
            anchor, subject_anchor_strength, vae.downscale_index_formula,
        )
        return io.NodeOutput(positive, negative, {"samples": samples, "noise_mask": noise_mask})


from .distilled import ContentEngineLTXDirectMLFP32, ContentEngineLTXDistilledGuider, ContentEngineLTXDistilledSigmas


class ContentEngineLTXExtension(ComfyExtension):
    async def get_node_list(self) -> list[type[io.ComfyNode]]:
        return [ContentEngineLTXVDecodeCPU, ContentEngineLTXVImgToVideoCPU, ContentEngineLTXVMultiReferenceCPU, ContentEngineLTXVStructureGuideCPU, ContentEngineLTXDistilledSigmas, ContentEngineLTXDistilledGuider, ContentEngineLTXDirectMLFP32]


async def comfy_entrypoint() -> ContentEngineLTXExtension:
    return ContentEngineLTXExtension()
