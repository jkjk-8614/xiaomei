"""Request bodies for OpenAI-compatible image gateways."""

from contextlib import ExitStack
from math import gcd
from pathlib import Path


_SEEDREAM_55_EDIT_SIZES = {
    (1, 1): "1024x1024",
    (16, 9): "2048x1152",
    (9, 16): "1152x2048",
    (4, 3): "2048x1536",
    (3, 4): "1536x2048",
    (3, 2): "1536x1024",
    (2, 3): "1024x1536",
}


def seedream_55_edit_payload(model, prompt, dimensions):
    width, height = dimensions
    divisor = gcd(width, height) or 1
    ratio = (width // divisor, height // divisor)
    fields = {"model": model, "prompt": prompt, "n": 1, "response_format": "b64_json"}
    if ratio in _SEEDREAM_55_EDIT_SIZES:
        fields["size"] = _SEEDREAM_55_EDIT_SIZES[ratio]
    else:
        fields["ratio"] = "auto"
        if width and height:
            fields["prompt"] = f"输出画幅为 {ratio[0]}:{ratio[1]}（宽高比）。\n\n{prompt}"
    return fields


def generation_payload(model, prompt, size, *, quality="", background=None, references=(), aspect=""):
    payload = dict(model=model, prompt=prompt, size=size, n=1, response_format="url")
    if references:
        payload["image"] = references
    if aspect:
        payload["aspect_ratio"] = aspect
    if quality:
        payload["quality"] = quality
    payload.update(background or {})
    return payload


def json_proxy_payload(model, prompt, size, references):
    options = {"response_format": "url"}
    if references:
        options["image"] = references
    return dict(model=model, prompt=prompt, size=size, extra_body=options)


async def post_video_image_request(
    client, base_url, model, prompt, ratio, references, *,
    resolve_local, publish, content_type, headers, post_with_retry,
):
    api_root = base_url if base_url.endswith("/v1") else f"{base_url}/v1"
    endpoint = f"{api_root}/videos"
    fields = dict(model=model, prompt=prompt, aspect_ratio=ratio)
    inputs = [(ref, resolve_local(ref)) for ref in references[:6]]
    if not any(path for _, path in inputs):
        if inputs:
            fields["images"] = [await publish(ref) for ref, _ in inputs]
        return await post_with_retry(client, "POST", endpoint, attempts=2, headers=headers(), json=fields)

    public_urls = []
    for ref, path in inputs:
        if not path:
            url = await publish(ref)
            if url:
                public_urls.append(url)
    if public_urls:
        fields["images"] = public_urls
    with ExitStack() as uploads:
        files = []
        for _, path in inputs:
            if path:
                stream = uploads.enter_context(open(path, "rb"))
                files.append(("images", (Path(path).name, stream, content_type(path))))
        return await client.post(endpoint, data=fields, files=files, headers=headers(multipart=True))
