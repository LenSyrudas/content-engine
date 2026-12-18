import comfy.samplers
import torch
from comfy_api.latest import io


class ContentEngineLTXDistilledSigmas(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ContentEngineLTXDistilledSigmas",
            display_name="LTX 13B distilled sigmas",
            category="sampling/custom_sampling/schedulers",
            inputs=[io.String.Input("values", default="1.0000, 0.9937, 0.9875, 0.9812, 0.9750, 0.9094, 0.7250, 0.4219, 0.0")],
            outputs=[io.Sigmas.Output()],
        )

    @classmethod
    def execute(cls, values):
        return io.NodeOutput(torch.tensor([float(value.strip()) for value in values.split(",")], dtype=torch.float32))


class DistilledGuider(comfy.samplers.CFGGuider):
    def __init__(self, model, skip_steps_sigma_threshold):
        super().__init__(model)
        self.skip_steps_sigma_threshold = skip_steps_sigma_threshold

    def predict_noise(self, x, timestep, model_options={}, seed=None):
        if timestep > self.skip_steps_sigma_threshold:
            return torch.zeros_like(x)
        positive = self.conds["positive"]
        prediction = comfy.samplers.calc_cond_batch(self.inner_model, [positive], x, timestep, model_options)[0]
        for function in model_options.get("sampler_post_cfg_function", []):
            prediction = function({
                "denoised": prediction, "cond": positive, "uncond": None,
                "model": self.inner_model, "uncond_denoised": None,
                "cond_denoised": prediction, "sigma": timestep,
                "model_options": model_options, "input": x,
            })
        return prediction


class ContentEngineLTXDistilledGuider(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ContentEngineLTXDistilledGuider",
            display_name="LTX 13B distilled guider",
            category="sampling/custom_sampling/guiders",
            inputs=[
                io.Model.Input("model"), io.Conditioning.Input("positive"), io.Conditioning.Input("negative"),
                io.Float.Input("skip_steps_sigma_threshold", default=0.997, min=0.0, max=100.0, step=0.001),
            ],
            outputs=[io.Guider.Output()],
        )

    @classmethod
    def execute(cls, model, positive, negative, skip_steps_sigma_threshold):
        guider = DistilledGuider(model, skip_steps_sigma_threshold)
        guider.set_conds(positive, negative)
        return io.NodeOutput(guider)


class ContentEngineLTXDirectMLFP32(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id="ContentEngineLTXDirectMLFP32",
            display_name="LTX DirectML FP32 compute",
            category="model_patches",
            description="Uses supported FP32 compute while retaining compact checkpoint storage. FP16 produces invalid 13B output on the supported DirectML runtime.",
            inputs=[io.Model.Input("model")], outputs=[io.Model.Output()],
        )

    @classmethod
    def execute(cls, model):
        patched = model.clone()
        patched.set_model_compute_dtype(torch.float32)
        return io.NodeOutput(patched)
