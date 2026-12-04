import {
  applyRedactionStyle,
  bringAnnotationForward,
  canRedo,
  canUndo,
  CLIPBOARD_MISSING,
  CLIPBOARD_REFUSED,
  commitImageState,
  createHistory,
  createImageDocument,
  croppedPixelSize,
  detectMediaKindSync,
  duplicateImageAnnotation,
  enterFrameTool,
  exportFormatInfo,
  IMAGE_EXPORT_FORMATS,
  flipGeometryX,
  FULL_RECT,
  applyAnnotationStyle,
  imageLayerCrop,
  imageLayerCropPixels,
  imageLayers,
  isFullRect,
  matchKeybind,
  moveAnnotation,
  nudgeCrop,
  nudgeLayerCrop,
  orientedSize,
  restoreImageDocumentState,
  placeImageLayer,
  redoImageState,
  removeImageAnnotation,
  removeImageRedaction,
  replaceImageAnnotation,
  resetImageTransform,
  rotateGeometryCw,
  selectedAnnotation,
  selectImageTool,
  sendAnnotationBackward,
  setImageLayerCrop,
  sourceRectToView,
  undoImageState,
  updateImageFrame,
  updateRedaction,
  viewRectToSource,
  type AnnotationStyle,
  type FileLike,
  type FrameConfig,
  type ImageDocumentState,
  type ImageGeometry,
  type ImageHistory,
  type ImageLayer,
  type ImageTool,
  type KeybindAction,
  type RedactionStyle,
} from "@edit-here/core";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  encodableImageFormat,
  encodableImageFormats,
  imageExportOutput,
} from "../../lib/image-encoders";
import { handOffUnlessAborted } from "../../lib/abortable";
import { randomId } from "../../lib/new-id";
import { capturedPngAction } from "../../lib/png-fallback";
import { detectPlatform, isEditableTarget } from "../../lib/platform";
import { useObjectUrl } from "../../lib/use-object-url";
import { usePersist } from "../../lib/use-persist";
import { restoreNotice, useRestoreNotice } from "../restore-notice";
import type { EditorCommonProps, ExportedFile } from "../types";
import { aspectFits, TURNED_ASPECT, type AspectPreset } from "./aspect";
import { CropStage } from "./CropStage";
import { EditorFrame } from "../../components/EditorFrame";
import { AnnotationOverlay } from "./AnnotationOverlay";
import { createCanvasDraftStore } from "./canvas-draft";
import {
  hasImageOptions,
  ImageOptions,
  ImageToolBar,
  imageOptionsLabel,
  toolForAction,
  type CropTargetOption,
} from "./ImageDock";
import { PreviewStage } from "./PreviewStage";
import { RedactionOverlay } from "./RedactionOverlay";
import { exportImage, warmExportWorker } from "./export-client";
import { renderThumbnailCanvas, type LayerSources } from "./render";
import { encodeThumbnailCanvas, THUMBNAIL_EDGE } from "../../lib/thumbnail";
import { useCropSource } from "./crop-source";
import { trackEvent } from "../../lib/analytics";
import type { StageViewportController } from "./use-stage-viewport";
import {
  closeDecodedImage,
  decodeImage,
  useImageSource,
  type DecodedImage,
} from "./use-image-source";

export function ImageEditor(props: EditorCommonProps) {
  const source = useImageSource(props.file);
  const { onRegisterActions, onMediaError } = props;
  const fileName = props.file.name;

  useEffect(() => {
    if (source.kind !== "ready") onRegisterActions({ busy: source.kind === "loading" });
  }, [source.kind, onRegisterActions]);

  useEffect(() => {
    if (source.kind !== "error") return;
    onMediaError?.(
      `${fileName} couldn't be opened. It may be damaged, or not an image this browser can read.`,
    );
  }, [source.kind, onMediaError, fileName]);

  switch (source.kind) {
    case "loading":
      return (
        <div
          className="flex flex-1 items-center justify-center text-sm text-ink-muted"
          role="status"
        >
          Decoding image…
        </div>
      );
    case "error":
      // The shell closes the editor and shows why on Home.
      return null;
    case "ready":
      return <ImageWorkspace {...props} image={source.image} />;
    default: {
      const _exhaustive: never = source;
      return _exhaustive;
    }
  }
}

function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  // Give the download a moment to start before the URL goes away.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

type Direction = { readonly dx: number; readonly dy: number };

function isControl(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('button, a[href], input, select, textarea, [role="slider"], [role="switch"]') !==
      null
  );
}

/** True when the active tool shows a selection that Delete and Escape act on. */
function hasSelection(s: ImageDocumentState): boolean {
  return s.tool === "redact" ? s.selectedRedactionId !== null : selectedAnnotation(s) !== null;
}

/** Files the canvas takes as image layers. */
function isImageFile(file: FileLike): boolean {
  return detectMediaKindSync(file) === "image";
}

/** What the crop tool works on: the base image, or one picture on the canvas. */
type CropTarget = { readonly kind: "base" } | { readonly kind: "layer"; readonly id: string };

const BASE_TARGET: CropTarget = { kind: "base" };
/** The crop target selector's value for the base image (layer ids are UUIDs). */
const BASE_TARGET_VALUE = "base";

function sameTarget(a: CropTarget, b: CropTarget): boolean {
  return a.kind === "base" ? b.kind === "base" : b.kind === "layer" && a.id === b.id;
}

/** The image layer `target` names in `state`, or null for the base or a layer that is gone. */
function targetLayer(target: CropTarget, state: ImageDocumentState): ImageLayer | null {
  if (target.kind === "base") return null;
  return imageLayers(state.annotations).find((layer) => layer.id === target.id) ?? null;
}

/** How far a duplicate lands from its original, in view space. */
const DUPLICATE_OFFSET = { x: 0.03, y: 0.03 } as const;

/** A picture on the canvas: its file (kept for saving) and decoded bitmaps. */
type LayerAsset = { readonly file: File; readonly image: DecodedImage };

/**
 * Decoded pictures for image layers, by asset id. Assets stay while the editor is open, so undo
 * can bring back a deleted layer; their bitmaps are freed when it closes.
 */
function useLayerAssets(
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
          if (asset === null && alive.current)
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

const ARROWS: Readonly<Record<string, Direction>> = {
  ArrowLeft: { dx: -1, dy: 0 },
  ArrowRight: { dx: 1, dy: 0 },
  ArrowUp: { dx: 0, dy: -1 },
  ArrowDown: { dx: 0, dy: 1 },
};

function ImageWorkspace({
  file,
  image,
  onStatus,
  onRegisterActions,
  initialState,
  initialExtraFiles,
  onPersistState,
  onSaveThumbnail,
}: EditorCommonProps & { image: DecodedImage }) {
  const [platform] = useState(detectPlatform);
  const [restore] = useState(() => {
    const fresh = createImageDocument(image.size);
    // A project saved before its first edit stores null.
    if (initialState === undefined || initialState === null) return { state: fresh, notice: null };
    const restored = restoreImageDocumentState(
      initialState,
      new Set(initialExtraFiles?.keys() ?? []),
      fresh,
    );
    return { state: restored?.state ?? fresh, notice: restoreNotice(restored) };
  });
  const [history, setHistory] = useState<ImageHistory>(() => createHistory(restore.state));
  useRestoreNotice(restore.notice, onStatus);
  const [draft, setDraft] = useState<ImageDocumentState | null>(null);
  // Gestures on the canvas draft outside React state; the editor and its controls follow only
  // the changes the controls show.
  const [canvasDraft] = useState(createCanvasDraftStore);
  const controlsDraft = useSyncExternalStore(canvasDraft.subscribe, canvasDraft.getControls);
  const [liveCrop, setLiveCrop] = useState<ImageGeometry | null>(null);
  const [aspect, setAspect] = useState<AspectPreset>("free");
  const [cropTarget, setCropTarget] = useState<CropTarget>(BASE_TARGET);
  const cropTargetRef = useRef(cropTarget);
  useLayoutEffect(() => {
    cropTargetRef.current = cropTarget;
  });
  const frameVisited = useRef(history.present.frame.enabled);
  const stageRef = useRef<HTMLElement>(null);
  const viewportRef = useRef<StageViewportController | null>(null);
  const pickerRef = useRef<HTMLInputElement>(null);
  const reportError = useCallback((message: string) => onStatus(message, "error"), [onStatus]);
  const { assets, add: addAsset } = useLayerAssets(initialExtraFiles, reportError);

  const present = history.present;
  const shown = draft ?? controlsDraft ?? present;

  const update = useCallback(
    (fn: (state: ImageDocumentState) => ImageDocumentState) =>
      setHistory((h) => commitImageState(h, fn(h.present))),
    [],
  );

  // Undo and redo read the latest history through this ref; so does entering the crop tool.
  const historyRef = useRef(history);
  useLayoutEffect(() => {
    historyRef.current = history;
  });

  /** Crops `next` from now on. A new target starts with a free aspect, so zriz doesn't refit it. */
  const chooseCropTarget = useCallback((next: CropTarget) => {
    if (sameTarget(next, cropTargetRef.current)) return;
    cropTargetRef.current = next;
    setCropTarget(next);
    setLiveCrop(null);
    setAspect("free");
  }, []);

  // --- commands ---------------------------------------------------------------------------
  const setTool = useCallback(
    (tool: ImageTool) => {
      if (tool !== "select") trackEvent("tool_used", { kind: "image", tool });
      setDraft(null);
      canvasDraft.set(null);
      const before = historyRef.current.present;
      if (tool === "crop" && before.tool !== "crop") {
        // Crop what is selected: a picture on the canvas, or else the base image.
        const selected = selectedAnnotation(before);
        chooseCropTarget(
          selected?.kind === "image" ? { kind: "layer", id: selected.id } : BASE_TARGET,
        );
      }
      if (tool === "frame") {
        const first = !frameVisited.current;
        frameVisited.current = true;
        update((s) => enterFrameTool(selectImageTool(s, "frame"), first));
        return;
      }
      update((s) => selectImageTool(s, tool));
    },
    [update, chooseCropTarget, canvasDraft],
  );

  const rotate = useCallback(() => {
    update(rotateGeometryCw);
    setAspect((current) => TURNED_ASPECT[current]);
  }, [update]);
  const flip = useCallback(() => update(flipGeometryX), [update]);
  const reset = useCallback(() => {
    update(resetImageTransform);
    setAspect("free");
  }, [update]);
  const toggleTransparent = useCallback(
    () => update((s) => ({ ...s, transparent: !s.transparent })),
    [update],
  );
  const setTransparent = useCallback(
    (transparent: boolean) => update((s) => ({ ...s, transparent })),
    [update],
  );
  /** Deletes the selected drawing or picture in select mode, or the selected box in redact. */
  const deleteSelected = useCallback(() => {
    update((s) => {
      if (s.tool === "redact") {
        return s.selectedRedactionId === null ? s : removeImageRedaction(s, s.selectedRedactionId);
      }
      const selected = selectedAnnotation(s);
      return selected === null ? s : removeImageAnnotation(s, selected.id);
    });
  }, [update]);
  /** Applies `op` to the selected drawing or picture, if one is on screen. */
  const withSelected = useCallback(
    (op: (s: ImageDocumentState, id: string) => ImageDocumentState) =>
      update((s) => {
        const selected = selectedAnnotation(s);
        return selected === null ? s : op(s, selected.id);
      }),
    [update],
  );
  const duplicateSelected = useCallback(
    () =>
      withSelected((s, id) =>
        duplicateImageAnnotation({ state: s, id, newId: randomId(), offset: DUPLICATE_OFFSET }),
      ),
    [withSelected],
  );
  const bringForward = useCallback(() => withSelected(bringAnnotationForward), [withSelected]);
  const sendBackward = useCallback(() => withSelected(sendAnnotationBackward), [withSelected]);
  const selectAnnotation = useCallback(
    (id: string | null) => update((s) => ({ ...s, selectedAnnotationId: id })),
    [update],
  );
  const selectRedaction = useCallback(
    (id: string | null) => update((s) => ({ ...s, selectedRedactionId: id })),
    [update],
  );

  const nudge = useCallback(
    (direction: Direction, step: number) => {
      update((s) => {
        if (s.tool === "crop") {
          const layer = targetLayer(cropTargetRef.current, s);
          if (layer !== null) {
            return setImageLayerCrop({
              state: s,
              id: layer.id,
              crop: nudgeLayerCrop({
                crop: imageLayerCrop(layer),
                oriented: { width: layer.naturalWidth, height: layer.naturalHeight },
                dxPixels: direction.dx * step,
                dyPixels: direction.dy * step,
              }),
            });
          }
          return {
            ...s,
            crop: nudgeCrop({
              crop: s.crop,
              oriented: orientedSize(image.size, s.rotation),
              dxPixels: direction.dx * step,
              dyPixels: direction.dy * step,
            }),
          };
        }
        const pixels = croppedPixelSize(image.size, s);
        const annotation = s.annotations.find((a) => a.id === s.selectedAnnotationId);
        if (s.tool === "select" && annotation !== undefined) {
          return replaceImageAnnotation(
            s,
            moveAnnotation({
              annotation,
              dx: (direction.dx * step) / pixels.width,
              dy: (direction.dy * step) / pixels.height,
              geometry: s,
            }),
          );
        }
        const selected = s.redactions.find((r) => r.id === s.selectedRedactionId);
        if (s.tool !== "redact" || selected === undefined) return s;
        const view = sourceRectToView(selected.rect, s);
        const moved = {
          ...view,
          x: view.x + (direction.dx * step) / pixels.width,
          y: view.y + (direction.dy * step) / pixels.height,
        };
        return {
          ...s,
          redactions: updateRedaction(s.redactions, selected.id, {
            rect: viewRectToSource(moved, s),
          }),
        };
      });
    },
    [image.size, update],
  );

  // Undo and redo can restore a crop that no longer fits the chosen aspect preset (say, from
  // before a rotate); drop the preset then so zriz doesn't refit the restored crop.
  const travel = useCallback(
    (step: (h: ImageHistory) => ImageHistory) => {
      setDraft(null);
      canvasDraft.set(null);
      const next = step(historyRef.current);
      historyRef.current = next;
      setHistory(next);
      const size = croppedPixelSize(image.size, next.present);
      setAspect((current) => (aspectFits(current, size) ? current : "free"));
    },
    [image.size, canvasDraft],
  );
  const undo = useCallback(() => travel(undoImageState), [travel]);
  const redo = useCallback(() => travel(redoImageState), [travel]);

  // --- pictures on the canvas ---------------------------------------------------------------
  const appendFiles = useCallback(
    async (files: readonly File[]) => {
      const pictures = files.filter(isImageFile);
      if (pictures.length < files.length) {
        onStatus("Only images can be added to the canvas.", "error");
      }
      let added = 0;
      // One at a time, so each lands after the one before it.
      for (const picture of pictures) {
        const assetId = randomId();
        const asset = await addAsset(assetId, picture);
        if (asset === null) {
          onStatus(`Could not read ${picture.name}.`, "error");
          continue;
        }
        setDraft(null);
        canvasDraft.set(null);
        update((s) =>
          placeImageLayer({
            state: s,
            source: image.size,
            natural: asset.image.size,
            id: randomId(),
            assetId,
          }),
        );
        added += 1;
      }
      if (added > 0) {
        // Show the whole composition, including what was just placed beside the image.
        viewportRef.current?.fit();
        onStatus(
          added === 1 ? "Added image to canvas" : `Added ${added} images to canvas`,
          "success",
        );
      }
    },
    [addAsset, image.size, onStatus, update, canvasDraft],
  );
  const chooseImages = useCallback(() => pickerRef.current?.click(), []);

  const previewLayers: LayerSources = useMemo(
    () => new Map([...assets].map(([id, asset]) => [id, asset.image.preview])),
    [assets],
  );
  const fullLayers: LayerSources = useMemo(
    () => new Map([...assets].map(([id, asset]) => [id, asset.image.full])),
    [assets],
  );

  // --- persistence ----------------------------------------------------------------------------
  /**
   * A thumbnail of `state` as it would export, for Home's recent list. Drawn and read back right
   * away, while the bitmaps are open, then encoded off the main thread; when they are already
   * closed (the editor is closing) there is none and the saved one stays.
   */
  const thumbnailOf = useCallback(
    (state: ImageDocumentState): Promise<string | null> | undefined => {
      try {
        const canvas = renderThumbnailCanvas({
          source: image.preview,
          sourceSize: image.size,
          state,
          layers: previewLayers,
          edge: THUMBNAIL_EDGE,
        });
        return encodeThumbnailCanvas(canvas);
      } catch {
        return undefined;
      }
    },
    [image, previewLayers],
  );

  // The saved files are the pictures the document uses now; undo history is not saved.
  const persisted = useMemo(() => {
    const files = new Map<string, File>();
    for (const layer of imageLayers(present.annotations)) {
      const asset = assets.get(layer.assetId);
      if (asset !== undefined) files.set(layer.assetId, asset.file);
    }
    return { state: present, files };
  }, [present, assets]);
  usePersist(
    persisted,
    onPersistState === undefined
      ? undefined
      : (value) => {
          const thumbnail = thumbnailOf(value.state);
          onPersistState({
            state: value.state,
            extraFiles: value.files,
            ...(thumbnail === undefined ? {} : { thumbnail }),
          });
        },
  );
  // The shell makes Home's thumbnail of a newly opened file, but can't draw a photo only libheif
  // decodes; save one from here once. Only before the project's first edit: an edited project
  // already has one, and its saved layers may still be loading. It sets the thumbnail alone and
  // only when none is saved, so a layer another tab added meanwhile is kept.
  const savedHeifThumbnail = useRef(false);
  const unedited = initialState === undefined || initialState === null;
  useEffect(() => {
    if (image.native || !unedited || savedHeifThumbnail.current) return;
    if (onSaveThumbnail === undefined) return;
    const thumbnail = thumbnailOf(persisted.state);
    if (thumbnail === undefined) return;
    savedHeifThumbnail.current = true;
    onSaveThumbnail(thumbnail);
  }, [image, unedited, onSaveThumbnail, persisted, thumbnailOf]);

  // --- export and copy ----------------------------------------------------------------------
  // Load the export worker once the editor is up, so the first Copy or Export doesn't wait for it.
  useEffect(() => {
    if (typeof requestIdleCallback === "undefined") {
      const timer = setTimeout(warmExportWorker, 1000);
      return () => clearTimeout(timer);
    }
    const handle = requestIdleCallback(warmExportWorker, { timeout: 2000 });
    return () => cancelIdleCallback(handle);
  }, []);

  const presentRef = useRef(present);
  useLayoutEffect(() => {
    presentRef.current = present;
  });

  const exportFile = useCallback(
    async (requested: string | undefined, signal: AbortSignal): Promise<ExportedFile> => {
      const state = presentRef.current;
      // A format picked from the menu exports now, before the state's own format catches up.
      const format = encodableImageFormat(
        IMAGE_EXPORT_FORMATS.find((f) => f.format === requested)?.format ?? state.exportFormat,
      );
      const blob = await exportImage(
        { source: image.full, sourceSize: image.size, state, layers: fullLayers, format },
        signal,
      );
      // Named for the bytes it holds, in case an encoder still handed back another format.
      const output = imageExportOutput({ sourceName: file.name, blob, requested: format });
      downloadBlob(blob, output.fileName);
      return { ...output, note: null };
    },
    [file.name, image, fullLayers],
  );

  /** Copies the result as a PNG; settles when the clipboard took it (the header then says so). */
  const copy = useCallback(
    (signal: AbortSignal, handOff: () => void): Promise<void> => {
      const encode: Parameters<typeof exportImage>[0] = {
        source: image.full,
        sourceSize: image.size,
        state: presentRef.current,
        layers: fullLayers,
        format: "image/png",
      };
      // Hand the clipboard a promise right away so Safari keeps the user gesture.
      const png = exportImage(encode, signal);
      const fallback = capturedPngAction({
        png,
        encodeAgain: (retry) => exportImage(encode, retry),
        save: (blob) =>
          downloadBlob(
            blob,
            imageExportOutput({ sourceName: file.name, blob, requested: "image/png" }).fileName,
          ),
        onFailed: () => onStatus("The PNG couldn't be saved.", "error"),
      });
      if (typeof ClipboardItem === "undefined" || navigator.clipboard?.write === undefined) {
        onStatus(CLIPBOARD_MISSING, "error", fallback);
        return Promise.reject(new Error("Clipboard images are not supported."));
      }
      return navigator.clipboard
        .write([new ClipboardItem({ "image/png": handOffUnlessAborted(png, signal, handOff) })])
        .catch((cause: unknown) => {
          if (!signal.aborted) onStatus(CLIPBOARD_REFUSED, "error", fallback);
          throw cause;
        });
    },
    [image, fullLayers, onStatus, file.name],
  );

  // A saved WebP choice opened in Safari, which can't encode WebP, exports and reads as PNG.
  const exportFormat = encodableImageFormat(present.exportFormat);
  const formatLabel = exportFormatInfo(exportFormat).label;
  const undoable = canUndo(history);
  const redoable = canRedo(history);
  const exportFormats = useMemo(
    () => ({
      options: encodableImageFormats().map((f) => ({ id: f.format, label: f.label })),
      selected: exportFormat,
      onSelect: (id: string) => {
        const format = IMAGE_EXPORT_FORMATS.find((f) => f.format === id)?.format;
        if (format !== undefined) update((s) => ({ ...s, exportFormat: format }));
      },
    }),
    [exportFormat, update],
  );
  useEffect(() => {
    onRegisterActions({
      primaryAction: "copy",
      copy,
      exportFile,
      undo,
      redo,
      canUndo: undoable,
      canRedo: redoable,
      exportLabel: `Export ${formatLabel}`,
      exportFormats,
      copyLabel: "Copy image",
      appendFiles: (files) => void appendFiles(files),
      canAppend: isImageFile,
      appendLabel: "Add to canvas",
      appendDetail: "Place it next to this image",
    });
  }, [
    appendFiles,
    copy,
    exportFile,
    undo,
    redo,
    undoable,
    redoable,
    formatLabel,
    exportFormats,
    onRegisterActions,
  ]);

  // --- keyboard -----------------------------------------------------------------------------
  // Enter finishes the crop; `finishCrop` is defined with the crop target below.
  const finishCropRef = useRef<() => void>(() => undefined);
  const handlers = {
    setTool,
    rotate,
    flip,
    reset,
    toggleTransparent,
    deleteSelected,
    duplicateSelected,
    bringForward,
    sendBackward,
    nudge,
    selectRedaction,
    selectAnnotation,
    present,
  };
  const keyHandlers = useRef(handlers);
  useLayoutEffect(() => {
    keyHandlers.current = handlers;
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isEditableTarget(event.target)) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"]') !== null)
        return;
      const h = keyHandlers.current;
      // `image.nudge` in the catalog; Shift takes 10px steps, so arrows are matched here.
      const direction = ARROWS[event.key];
      if (direction !== undefined) {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        // Arrows belong to focused controls (sliders, toggle groups, zriz's crop area);
        // nudge only when focus is on the page or the stage itself.
        const target = event.target;
        const onStage =
          target === document.body ||
          (target instanceof HTMLElement &&
            stageRef.current?.contains(target) === true &&
            target.closest("[data-zriz-item]") === null);
        if (!onStage) return;
        event.preventDefault();
        h.nudge(direction, event.shiftKey ? 10 : 1);
        return;
      }
      const action = matchKeybind(event, "image");
      if (action === null) return;
      const tool = toolForAction(action);
      if (tool !== undefined) {
        event.preventDefault();
        h.setTool(tool);
        return;
      }
      const command: Partial<Record<KeybindAction, () => void>> = {
        "image.transparent": h.toggleTransparent,
        "image.rotate": h.rotate,
        "image.flip": h.flip,
        "image.reset": h.reset,
        "image.zoomIn": () => viewportRef.current?.zoomIn(),
        "image.zoomOut": () => viewportRef.current?.zoomOut(),
        "image.zoomReset": () => viewportRef.current?.fit(),
        "image.zoomActual": () => viewportRef.current?.actual(),
      };
      const onSelection: Partial<Record<KeybindAction, () => void>> = {
        "image.duplicate": h.duplicateSelected,
        "image.bringForward": h.bringForward,
        "image.sendBackward": h.sendBackward,
      };
      const run = command[action] ?? onSelection[action];
      if (run !== undefined) {
        if (action in onSelection && selectedAnnotation(h.present) === null) return;
        event.preventDefault();
        run();
        return;
      }
      switch (action) {
        case "image.done":
          // Enter finishes the crop; elsewhere it still presses a focused button.
          if (h.present.tool !== "crop" || isControl(event.target)) return;
          event.preventDefault();
          finishCropRef.current();
          return;
        case "image.deleteRedaction":
          if (!hasSelection(h.present)) return;
          event.preventDefault();
          h.deleteSelected();
          return;
        case "global.escape":
          // First clear the selection, then leave the tool for select mode.
          if (h.present.tool === "redact" && h.present.selectedRedactionId !== null) {
            h.selectRedaction(null);
          } else if (selectedAnnotation(h.present) !== null) {
            h.selectAnnotation(null);
          } else if (h.present.tool !== "select") {
            h.setTool("select");
          }
          return;
        default:
          return;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // --- panel callbacks ----------------------------------------------------------------------
  const onRedactionStyle = useCallback(
    (style: RedactionStyle) => update((s) => applyRedactionStyle(s, style)),
    [update],
  );

  /** Shows `apply` while a control drags; its final value makes one undo step. */
  const preview = useCallback(
    (apply: (s: ImageDocumentState) => ImageDocumentState, phase: "live" | "commit") => {
      if (phase === "live") {
        setDraft(apply(presentRef.current));
        return;
      }
      setDraft(null);
      update(apply);
    },
    [update],
  );

  const onIntensity = useCallback(
    (intensity: number, phase: "live" | "commit") =>
      preview(
        (s) =>
          s.selectedRedactionId === null
            ? s
            : {
                ...s,
                redactions: updateRedaction(s.redactions, s.selectedRedactionId, { intensity }),
              },
        phase,
      ),
    [preview],
  );

  const onFrame = useCallback(
    (patch: Partial<FrameConfig>, phase: "live" | "commit") =>
      preview((s) => updateImageFrame(s, patch), phase),
    [preview],
  );

  // The color picker reports every drag step; only its final value makes an undo step.
  const onAnnotationStyle = useCallback(
    (patch: Partial<AnnotationStyle>, phase: "live" | "commit") =>
      preview((s) => applyAnnotationStyle(s, patch), phase),
    [preview],
  );

  const onLayerRadius = useCallback(
    (radius: number, phase: "live" | "commit") =>
      preview((s) => {
        const selected = selectedAnnotation(s);
        return selected?.kind === "image" ? replaceImageAnnotation(s, { ...selected, radius }) : s;
      }, phase),
    [preview],
  );

  // --- crop target ----------------------------------------------------------------------------
  // The picture being cropped, while it is still on the canvas and decoded; else the base.
  const cropLayer = useMemo(() => {
    const layer = targetLayer(cropTarget, present);
    const asset = layer === null ? undefined : assets.get(layer.assetId);
    return layer !== null && asset !== undefined ? { layer, asset } : null;
  }, [cropTarget, present, assets]);
  const cropLayerId = cropLayer?.layer.id ?? null;
  // LGPL-3.0 §4(a): say where libheif is used, next to the photos it decoded.
  const usesLibheif =
    !image.native || Array.from(assets.values()).some((asset) => !asset.image.native);
  // The decoder chunk is already loaded once libheif has decoded a photo; its notice names the
  // commit this editor was built from, so a tab left open across a deploy still links its own.
  const [libheifNotice, setLibheifNotice] = useState<Blob | null>(null);
  useEffect(() => {
    if (!usesLibheif) return;
    let live = true;
    void import("../../lib/heif-decode").then((decoder) => {
      if (live) setLibheifNotice(decoder.libheifNotice);
    });
    return () => {
      live = false;
    };
  }, [usesLibheif]);
  const libheifNoticeUrl = useObjectUrl(libheifNotice);
  const cropSource = useCropSource(
    cropLayer?.asset.file ?? file,
    cropLayer?.asset.image ?? image,
    shown.tool === "crop",
  );

  const onCropCommit = useCallback(
    (geometry: ImageGeometry) =>
      update((s) =>
        cropLayerId === null
          ? { ...s, ...geometry }
          : setImageLayerCrop({ state: s, id: cropLayerId, crop: geometry.crop }),
      ),
    [update, cropLayerId],
  );

  const resetCrop = useCallback(() => {
    setAspect("free");
    update((s) =>
      cropLayerId === null
        ? { ...s, crop: FULL_RECT }
        : setImageLayerCrop({ state: s, id: cropLayerId, crop: FULL_RECT }),
    );
  }, [update, cropLayerId]);

  const finishCrop = useCallback(() => {
    setDraft(null);
    // Back to select with the cropped picture selected, ready to move.
    update((s) => {
      const next = selectImageTool(s, "select");
      return cropLayerId === null ? next : { ...next, selectedAnnotationId: cropLayerId };
    });
  }, [update, cropLayerId]);

  useLayoutEffect(() => {
    finishCropRef.current = finishCrop;
  });

  const layerCrop = cropLayer === null ? null : imageLayerCrop(cropLayer.layer);
  const { crop, rotation, flipX } = present;
  const cropGeometry = useMemo(
    () =>
      layerCrop === null
        ? { crop, rotation, flipX }
        : // A picture crops in its own orientation; the canvas turn applies after.
          { crop: layerCrop, rotation: 0 as const, flipX: false },
    [crop, rotation, flipX, layerCrop],
  );
  const cropSize =
    cropLayer === null
      ? croppedPixelSize(image.size, liveCrop ?? shown)
      : imageLayerCropPixels(cropLayer.layer, liveCrop?.crop);
  const cropResettable =
    cropLayer === null ? !isFullRect(present.crop) : !isFullRect(imageLayerCrop(cropLayer.layer));

  const shownAnnotations = shown.annotations;
  const cropTargets: readonly CropTargetOption[] = useMemo(
    () => [
      { value: BASE_TARGET_VALUE, label: "Base" },
      ...imageLayers(shownAnnotations).map((layer, index) => ({
        value: layer.id,
        label: `Image ${index + 2}`,
      })),
    ],
    [shownAnnotations],
  );
  const onCropTarget = useCallback(
    (value: string) =>
      chooseCropTarget(value === BASE_TARGET_VALUE ? BASE_TARGET : { kind: "layer", id: value }),
    [chooseCropTarget],
  );

  const dockProps = {
    state: shown,
    platform,
    sourceSize: image.size,
    cropSize,
    aspect,
    onAspect: setAspect,
    onFinishCrop: finishCrop,
    onRedactionStyle,
    onIntensity,
    onDeleteSelected: deleteSelected,
    onDuplicateSelected: duplicateSelected,
    onBringForward: bringForward,
    onSendBackward: sendBackward,
    onLayerRadius,
    onAnnotationStyle,
    onFrame,
    onTransparent: setTransparent,
    cropTargets,
    cropTarget: cropLayerId ?? BASE_TARGET_VALUE,
    onCropTarget,
    onResetCrop: resetCrop,
    cropResettable,
  };

  const overlay = (() => {
    switch (shown.tool) {
      case "redact":
        return (
          <RedactionOverlay
            base={present}
            shown={shown}
            onDraft={setDraft}
            onCommit={(next) => update(() => next)}
            onSelect={selectRedaction}
          />
        );
      case "select":
      case "pen":
      case "highlighter":
      case "arrow":
      case "rectangle":
      case "text":
        return (
          <AnnotationOverlay
            tool={shown.tool}
            source={image.size}
            base={present}
            shown={shown}
            draft={canvasDraft}
            onCommit={(next) => update(() => next)}
            onSelect={selectAnnotation}
            onEmptyPress={(event) => viewportRef.current?.panFromPress(event) ?? false}
          />
        );
      case "crop":
      case "frame":
        return undefined;
      default: {
        const _exhaustive: never = shown.tool;
        return _exhaustive;
      }
    }
  })();

  return (
    <EditorFrame
      bar={
        <ImageToolBar
          tool={shown.tool}
          platform={platform}
          onTool={setTool}
          onAddImage={chooseImages}
          onRotate={rotate}
          onFlip={flip}
          onReset={reset}
        />
      }
      tray={hasImageOptions(shown) ? <ImageOptions {...dockProps} /> : null}
      trayLabel={imageOptionsLabel(shown.tool)}
    >
      <section
        ref={stageRef}
        aria-label="Image"
        className={[
          "relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
          // Zoomed in, a focused drawing surface's own ring sits outside the clipped stage; this one
          // stays on screen.
          "after:pointer-events-none after:absolute after:inset-0 after:z-30 has-[[data-draw-surface]:focus-visible]:after:outline-2 has-[[data-draw-surface]:focus-visible]:after:-outline-offset-2 has-[[data-draw-surface]:focus-visible]:after:outline-brand has-[[data-draw-surface]:focus-visible]:after:outline-solid",
          // The preview reaches under the floating controls (its dot grid fills the window) and
          // pads its own content; the cropper keeps clear of them here.
          shown.tool === "crop" ? "pt-[var(--dock-top)] pb-[var(--dock-bottom)]" : "",
        ].join(" ")}
      >
        {shown.tool === "crop" ? (
          cropSource === null ? null : (
            <CropStage
              // zriz reads its image and value once; each target gets its own cropper.
              key={cropLayerId ?? BASE_TARGET_VALUE}
              src={cropSource}
              geometry={cropGeometry}
              aspect={aspect}
              onCommit={onCropCommit}
              onLive={setLiveCrop}
              onError={(message) => onStatus(message, "error")}
            />
          )
        ) : (
          <PreviewStage
            image={image}
            state={draft ?? present}
            canvasDraft={canvasDraft}
            savedRedactions={present.redactions}
            layers={previewLayers}
            label={`Edited ${file.name}`}
            overlay={overlay}
            platform={platform}
            controllerRef={viewportRef}
          />
        )}
        <input
          ref={pickerRef}
          type="file"
          accept="image/*,.heic,.heif"
          multiple
          className="hidden"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            const picked = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            if (picked.length > 0) void appendFiles(picked);
          }}
        />
        {shown.tool !== "crop" && usesLibheif && libheifNoticeUrl !== null ? (
          <a
            href={libheifNoticeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="absolute bottom-[calc(var(--dock-bottom)+8px)] left-2 z-20 rounded-xs px-1 text-xs text-ink-muted hover:text-ink hover:underline focus-visible:outline-2 focus-visible:outline-brand sm:bottom-3 sm:left-3"
          >
            Decoded with libheif · LGPL
          </a>
        ) : null}
      </section>
    </EditorFrame>
  );
}
