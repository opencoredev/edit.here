import { RADIUS_CORNERS } from "./component-radius";
import type { ColorMode, ComponentTokens, ComponentState } from "./theme-model";

/** Visual components beyond the six original controls. Utility providers have no canvas UI. */
export const BASE_UI_COMPONENTS = [
  ['accordion', 'Accordion'],
  ['alert-dialog', 'Alert dialog'],
  ['autocomplete', 'Autocomplete'],
  ['avatar', 'Avatar'],
  ['checkbox-group', 'Checkbox group'],
  ['collapsible', 'Collapsible'],
  ['context-menu', 'Context menu'],
  ['dialog', 'Dialog'],
  ['drawer', 'Drawer'],
  ['field', 'Field'],
  ['fieldset', 'Fieldset'],
  ['form', 'Form'],
  ['menu', 'Menu'],
  ['menubar', 'Menubar'],
  ['meter', 'Meter'],
  ['navigation-menu', 'Navigation menu'],
  ['number-field', 'Number field'],
  ['otp-field', 'OTP field'],
  ['popover', 'Popover'],
  ['preview-card', 'Preview card'],
  ['progress', 'Progress'],
  ['radio', 'Radio'],
  ['radio-group', 'Radio group'],
  ['scroll-area', 'Scroll area'],
  ['separator', 'Separator'],
  ['slider', 'Slider'],
  ['tabs', 'Tabs'],
  ['toast', 'Toast'],
  ['toggle', 'Toggle'],
  ['toggle-group', 'Toggle group'],
  ['toolbar', 'Toolbar'],
  ['tooltip', 'Tooltip'],
] as const;
export type CatalogComponentId = (typeof BASE_UI_COMPONENTS)[number][0];
export type CatalogPartId =
  | 'trigger'
  | 'content'
  | 'title'
  | 'description'
  | 'close'
  | 'backdrop'
  | 'track'
  | 'value'
  | 'error'
  | 'increment'
  | 'decrement'
  | 'image'
  | 'fallback'
  | 'separator'
  | 'viewport'
  | 'scrollbar'
  | 'link'
  | 'item'
  | 'list'
  | 'action'
  | 'panel'
  | 'legend'
  | 'group'
  | 'row'
  | 'clear';
export type CatalogScene =
  | 'default'
  | 'hover'
  | 'focus'
  | 'disabled'
  | 'open'
  | 'checked'
  | 'indeterminate'
  | 'selected'
  | 'pressed'
  | 'invalid'
  | 'valid'
  | 'readonly'
  | 'loading'
  | 'complete'
  | 'low'
  | 'high'
  | 'empty'
  | 'fallback';
type PartId =
  | CatalogPartId
  | 'control'
  | 'label'
  | 'input'
  | 'popover'
  | 'option'
  | 'indicator'
  | 'thumb';
export type CatalogPart = {
  id: PartId;
  label: string;
  properties: (keyof ComponentTokens)[];
  states: ComponentState[];
  defaults: Partial<ComponentTokens>;
  modeDefaults?: Partial<Record<ColorMode, Partial<ComponentTokens>>> | undefined;
  stateDefaults?: Partial<Record<ComponentState, Partial<ComponentTokens>>> | undefined;
  scenes?: CatalogScene[] | undefined;
};
const TEXT: (keyof ComponentTokens)[] = [
  'foreground',
  'font',
  'textSize',
  'lineHeight',
  'weight',
  'letterSpacing',
];
const ICON: (keyof ComponentTokens)[] = ['foreground', 'textSize'];
const SURFACE: (keyof ComponentTokens)[] = [
  'background',
  'backgroundOpacity',
  'opacity',
  'blur',
  'backdropBlur',
  'borderColor',
  'borderWidth',
  'radius',
  ...RADIUS_CORNERS,
  'shadow',
  'shadows',
];
const SPACE: (keyof ComponentTokens)[] = [
  'paddingTop',
  'paddingBottom',
  'paddingX',
  'paddingLeft',
  'paddingRight',
  'gap',
];
const PADDING = SPACE.filter((key) => key !== 'gap');
const INTERACTION: ComponentState[] = ['rest', 'hover', 'focus', 'disabled'];
const INTERACTION_SCENES: CatalogScene[] = [
  'default',
  'hover',
  'focus',
  'disabled',
];
const brand: Partial<ComponentTokens> = {
  background: 'color-1',
  foreground: 'neutral-1',
  borderColor: 'color-1',
};
const stateDefaults: CatalogPart['stateDefaults'] = {
  hover: { background: 'neutral-2', borderColor: 'neutral-5' },
  focus: { borderColor: 'color-1' },
  disabled: {
    background: 'neutral-2',
    foreground: 'neutral-6',
    borderColor: 'neutral-4',
    shadow: 'none',
  },
  pressed: { background: 'neutral-3', foreground: 'neutral-10' },
  selected: { background: 'neutral-3', foreground: 'neutral-10' },
  highlighted: { background: 'neutral-3', foreground: 'neutral-10' },
  open: { background: 'neutral-3', foreground: 'neutral-10' },
  invalid: { borderColor: 'error' },
  valid: { borderColor: 'success' },
  readonly: { background: 'neutral-2', foreground: 'neutral-8' },
  complete: { borderColor: 'color-1' },
};
const control = (
  id: PartId = 'control',
  label = 'Control',
  states = INTERACTION,
  defaults: Partial<ComponentTokens> = {},
): CatalogPart => ({
  id,
  label,
  states,
  properties: [...SURFACE, ...TEXT, ...SPACE],
  defaults: {
    background: 'neutral-1',
    borderColor: 'neutral-4',
    borderWidth: 's',
    radius: 's',
    foreground: 'neutral-10',
    font: 'body',
    textSize: 's',
    weight: 'medium',
    shadow: 's',
    paddingTop: 'xs',
    paddingBottom: 'xs',
    paddingX: 's',
    gap: 'xs',
    ...defaults,
  },
  stateDefaults,
});
const quietControl = (
  id: PartId,
  label: string,
  states = INTERACTION,
  defaults: Partial<ComponentTokens> = {},
): CatalogPart => ({
  ...control(id, label, states, {
    background: 'none',
    borderColor: 'none',
    borderWidth: 'none',
    shadow: 'none',
    ...defaults,
  }),
  stateDefaults: {
    ...stateDefaults,
    hover: { background: 'neutral-3' },
    disabled: { background: 'none', foreground: 'neutral-6', shadow: 'none' },
  },
});
const primaryAction = (label = 'Action'): CatalogPart => ({
  ...control('action', label, INTERACTION, brand),
  stateDefaults: {
    ...stateDefaults,
    hover: { ...brand, shadow: 'm' },
    focus: { ...brand },
  },
});
const text = (
  id: PartId = 'label',
  label = 'Label',
  defaults: Partial<ComponentTokens> = {},
): CatalogPart => ({
  id,
  label,
  properties: TEXT,
  states: ['rest', 'disabled', 'invalid'],
  defaults: { font: 'body', textSize: 's', weight: 'regular', ...defaults },
  stateDefaults: {
    disabled: { foreground: 'neutral-6' },
    invalid: id === 'error' ? { foreground: 'error' } : {},
  },
});
const surface = (
  id: PartId,
  label: string,
  defaults: Partial<ComponentTokens> = {},
): CatalogPart => ({
  id,
  label,
  properties: [...SURFACE, ...SPACE],
  states: ['rest'],
  defaults: {
    background: 'neutral-1',
    borderColor: 'neutral-4-transparent',
    borderWidth: 's',
    radius: 'm',
    paddingTop: 'm',
    paddingBottom: 'm',
    paddingX: 'm',
    gap: 's',
    ...defaults,
  },
});
const plainSurface = (
  id: PartId,
  label: string,
  defaults: Partial<ComponentTokens> = {},
): CatalogPart =>
  surface(id, label, {
    background: 'none',
    borderColor: 'none',
    borderWidth: 'none',
    radius: 'zero',
    paddingTop: 'zero',
    paddingBottom: 'zero',
    paddingX: 'zero',
    ...defaults,
  });
const popup = (defaults: Partial<ComponentTokens> = {}): CatalogPart => ({
  ...surface('popover', 'Popup', { shadow: 'm', gap: 'xs', ...defaults }),
  scenes: ['open'],
});
const menuPopup = (): CatalogPart =>
  popup({
    paddingTop: 'xxs',
    paddingBottom: 'xxs',
    paddingX: 'xxs',
    gap: 'xxs',
  });
const option = (radius: ComponentTokens['radius'] = 'xs'): CatalogPart => ({
  ...quietControl(
    'option',
    'Item',
    ['rest', 'highlighted', 'selected', 'disabled'],
    {
      radius,
      weight: 'regular',
      paddingTop: 'xxs',
      paddingBottom: 'xxs',
      paddingX: 'xs',
    },
  ),
  scenes: ['open'],
});
const actionLabel = (): CatalogPart => ({
  ...text('label', 'Label', { weight: 'medium' }),
  states: [...INTERACTION, 'pressed'],
  stateDefaults: {
    disabled: { foreground: 'neutral-6' },
    pressed: { foreground: 'neutral-10' },
  },
});
const actionControl = (label = 'Control'): CatalogPart => ({
  ...quietControl('control', label, [...INTERACTION, 'pressed']),
  properties: [...SURFACE, ...PADDING],
});
const title = () => text('title', 'Title', { textSize: 'm', weight: 'medium' });
const description = () =>
  text('description', 'Description', { foreground: 'neutral-7' });
const label = () => text('label', 'Label', { weight: 'medium' });
const separator = (): CatalogPart => ({
  id: 'separator',
  label: 'Separator',
  properties: ['borderColor', 'borderWidth'],
  states: ['rest'],
  defaults: { borderColor: 'neutral-4-transparent', borderWidth: 's' },
});
const modalParts = (
  alert = false,
  surfaceDefaults: Partial<ComponentTokens> = {},
): CatalogPart[] => [
  {
    ...control('trigger', 'Trigger'),
    scenes: ['default', 'hover', 'focus', 'disabled'],
  },
  {
    ...popup({
      paddingTop: 'l',
      paddingBottom: 'l',
      paddingX: 'l',
      gap: 's',
      shadow: 'l',
      ...surfaceDefaults,
    }),
    label: 'Surface',
  },
  {
    ...surface('backdrop', 'Backdrop', {
      background: 'neutral-10-transparent',
      borderWidth: 'none',
      radius: 'zero',
    }),
    modeDefaults: { dark: { background: 'neutral-1-transparent' } },
    properties: [...SURFACE],
    scenes: ['open'],
  },
  ...[
    title(),
    description(),
    primaryAction(),
    alert
      ? control('close', 'Close')
      : quietControl('close', 'Close', INTERACTION, { paddingX: 'xs' }),
  ].map((part) => ({ ...part, scenes: ['open'] as CatalogScene[] })),
];
const menuParts = (): CatalogPart[] => [
  control('trigger', 'Trigger', [...INTERACTION, 'open']),
  menuPopup(),
  option(),
  {
    ...text('label', 'Group label', {
      foreground: 'neutral-6',
      textSize: 'xs',
      weight: 'medium',
    }),
    scenes: ['open'],
  },
  { ...separator(), scenes: ['open'] },
  { ...text('indicator', 'Checkmark'), properties: ICON, scenes: ['open'] },
];
const rangeParts = (interactive: boolean, meter = false): CatalogPart[] => [
  {
    ...surface('track', 'Track', {
      background: 'neutral-3',
      borderWidth: 'none',
      radius: 'full',
      controlSize: 'xxs',
      paddingTop: 'zero',
      paddingBottom: 'zero',
      paddingX: 'zero',
    }),
    properties: [...SURFACE, 'controlSize'],
    states: interactive ? INTERACTION : ['rest'],
  },
  {
    ...surface('indicator', 'Fill', {
      background: 'color-1',
      borderWidth: 'none',
      radius: 'full',
      paddingTop: 'zero',
      paddingBottom: 'zero',
      paddingX: 'zero',
    }),
    properties: [...SURFACE],
    states: interactive
      ? ['rest', 'disabled']
      : meter
        ? ['rest', 'low', 'high']
        : ['rest', 'loading', 'complete'],
    stateDefaults: {
      disabled: { background: 'neutral-5' },
      low: { background: 'warning' },
      high: { background: 'error' },
    },
  },
  ...(interactive
    ? [
        {
          ...control('thumb', 'Thumb'),
          properties: [...SURFACE, 'controlSize'],
          defaults: {
            ...control().defaults,
            radius: 'full',
            controlSize: 'm',
            borderColor: 'color-1',
            paddingTop: 'zero',
            paddingBottom: 'zero',
            paddingX: 'zero',
            shadow: 's',
          },
          stateDefaults: {
            hover: { borderColor: 'color-1' },
            focus: { borderColor: 'color-1' },
            disabled: {
              background: 'neutral-2',
              borderColor: 'neutral-5-transparent',
              shadow: 'none',
            },
          },
        } satisfies CatalogPart,
      ]
    : []),
  label(),
  text('value', 'Value', { textSize: 'xs', foreground: 'neutral-7' }),
];
/**
 * edit.here keeps only the entries of the components it renders (see AGENTS.md). Another
 * component's parts throw in getComponentParts until its entry is copied back from Graphical.
 */
export const CATALOG: Partial<
  Record<CatalogComponentId, { scenes: CatalogScene[]; parts: CatalogPart[] }>
> = {
  dialog: { scenes: ['default', 'open'], parts: modalParts() },
  menu: { scenes: [...INTERACTION_SCENES, 'open'], parts: menuParts() },
  popover: {
    scenes: [...INTERACTION_SCENES, 'open'],
    parts: modalParts()
      .filter((p) => p.id !== 'backdrop')
      .map((part) =>
        part.id === 'popover' ? { ...popup(), label: 'Surface' } : part,
      ),
  },
  progress: {
    scenes: ['default', 'loading', 'complete'],
    parts: rangeParts(false),
  },
  slider: { scenes: [...INTERACTION_SCENES], parts: rangeParts(true) },
  toggle: {
    scenes: [...INTERACTION_SCENES, 'pressed'],
    parts: [actionControl(), actionLabel()],
  },
  'toggle-group': {
    scenes: [...INTERACTION_SCENES, 'pressed'],
    parts: [
      plainSurface('group', 'Group', { gap: 'xxs' }),
      actionControl('Toggle'),
      actionLabel(),
    ],
  },
  tooltip: {
    scenes: ['default', 'hover', 'focus', 'open', 'disabled'],
    parts: [
      quietControl('trigger', 'Trigger', INTERACTION, { paddingX: 'xs' }),
      {
        ...popup(),
        defaults: {
          ...popup().defaults,
          background: 'neutral-10',
          foreground: 'neutral-1',
          borderColor: 'none',
          borderWidth: 'none',
          paddingTop: 'xxs',
          paddingBottom: 'xxs',
          paddingX: 'xs',
          radius: 's',
          shadow: 's',
          textSize: 'xs',
          weight: 'medium',
        },
        properties: [...SURFACE, ...SPACE, ...TEXT],
      },
    ],
  },
};
export function isCatalogComponent(id: string): id is CatalogComponentId {
  return Object.hasOwn(CATALOG, id);
}
