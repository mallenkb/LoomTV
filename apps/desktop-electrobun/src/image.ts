import { dlopen, FFIType as t, toArrayBuffer } from "bun:ffi";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
const p = t.ptr,
  i = t.i32;
const lib = dlopen(resolve("../Resources/app/loom/resources/loom-window.dylib"), {
  loomImageCreate: { args: [p, t.u64_fast], returns: p },
  loomImageRelease: { args: [p], returns: t.void },
  loomImageWidth: { args: [p], returns: t.u64_fast },
  loomImageHeight: { args: [p], returns: t.u64_fast },
  loomImageCrop: { args: [p, i, i, i, i], returns: p },
  loomImageResize: { args: [p, i, i], returns: p },
  loomImageEncode: { args: [p, i, i], returns: p },
  loomDataSize: { args: [p], returns: t.u64_fast },
  loomDataBytes: { args: [p], returns: p },
  loomDataRelease: { args: [p], returns: t.void },
}).symbols;
type ImageHandle = NonNullable<ReturnType<typeof lib.loomImageCreate>>;
const finalizer = new FinalizationRegistry<ImageHandle>((pointer) => lib.loomImageRelease(pointer));
class CocoaImage {
  constructor(private pointer: ImageHandle | null) {
    if (pointer) finalizer.register(this, pointer);
  }
  isEmpty() {
    return !this.pointer;
  }
  getSize() {
    return this.pointer
      ? {
          width: Number(lib.loomImageWidth(this.pointer)),
          height: Number(lib.loomImageHeight(this.pointer)),
        }
      : { width: 0, height: 0 };
  }
  crop(r: { x: number; y: number; width: number; height: number }) {
    return new CocoaImage(
      this.pointer && lib.loomImageCrop(this.pointer, r.x, r.y, r.width, r.height),
    );
  }
  resize(size: { width: number; height?: number }) {
    const bounds = this.getSize();
    return new CocoaImage(
      this.pointer &&
        lib.loomImageResize(
          this.pointer,
          size.width,
          size.height ?? Math.round((size.width * bounds.height) / bounds.width),
        ),
    );
  }
  private encode(jpeg: boolean, quality: number) {
    const data = this.pointer && lib.loomImageEncode(this.pointer, Number(jpeg), quality);
    if (!data) return Buffer.alloc(0);
    try {
      return Buffer.from(
        new Uint8Array(toArrayBuffer(lib.loomDataBytes(data)!, 0, Number(lib.loomDataSize(data)))),
      );
    } finally {
      lib.loomDataRelease(data);
    }
  }
  toPNG() {
    return this.encode(false, 100);
  }
  toJPEG(quality: number) {
    return this.encode(true, quality);
  }
}
export const nativeImage = {
  createFromBuffer(bytes: Buffer) {
    return new CocoaImage(bytes.length ? lib.loomImageCreate(bytes, bytes.length) : null);
  },
  createFromPath(path: string) {
    return this.createFromBuffer(readFileSync(path));
  },
};
