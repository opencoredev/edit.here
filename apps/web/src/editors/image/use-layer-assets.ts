import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { closeDecodedImage, decodeImage, type DecodedImage } from "./use-image-source";

/** A picture on the canvas: its file (kept for saving) and decoded bitmaps. */
export type LayerAsset = { readonly file: File; readonly image: DecodedImage };

/**
 * Decoded pictures for image layers, by asset id. Assets stay while the editor is open, so undo
 * can bring back a deleted layer; their bitmaps are freed when it closes.
 */
export function useLayerAssets(
  initial: ReadonlyMap<string, File> | undefined,
  onError: (message: string) => void,
) {
  const [assets, setAssets] = useState<ReadonlyMap<string, LayerAsset>>(() => new Map());
  const owned = useRef(new Map<string, LayerAsset>());
  const alive = useRef(true);
  const lifetime = useRef(new AbortController());

  const add = useCallback(async (id: string, file: File): Promise<LayerAsset | null> => {
    try {
      const image = await decodeImage(file, lifetime.current.signal);
      if (!alive.current) {
        closeDecodedImage(image);
        return null;
      }
      const asset = { file, image };
      owned.current.set(id, asset);
      setAssets(new Map(owned.current));
      return asset;
    } catch {
      return null;
    }
  }, []);

  const onErrorRef = useRef(onError);
  useLayoutEffect(() => {
    onErrorRef.current = onError;
  });
  const initialRef = useRef(initial);
  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    lifetime.current = controller;
    const assetsOwned = owned.current;
    const restore = initialRef.current;
    if (restore !== undefined) {
      for (const [id, file] of restore) {
        void add(id, file).then((asset) => {
          if (asset === null && !controller.signal.aborted)
            onErrorRef.current(`Could not restore ${file.name}.`);
        });
      }
    }
    return () => {
      alive.current = false;
      controller.abort();
      for (const asset of assetsOwned.values()) closeDecodedImage(asset.image);
      assetsOwned.clear();
    };
  }, [add]);

  return { assets, add };
}
