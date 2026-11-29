'use client';

import type { SVGProps } from 'react';
import {
  ArrowRight as LucideArrowRight,
  ArrowUp as LucideArrowUp,
  Bold as LucideBold,
  BookOpen as LucideBookOpen,
  CalendarDays as LucideCalendarDays,
  CalendarPlus as LucideCalendarPlus,
  Check as LucideCheck,
  CheckCheck as LucideCheckCheck,
  ChevronDown as LucideChevronDown,
  ChevronLeft as LucideChevronLeft,
  ChevronRight as LucideChevronRight,
  Copy as LucideCopy,
  CreditCard as LucideCreditCard,
  Download as LucideDownload,
  FilePlus as LucideFilePlus,
  FileText as LucideFileText,
  FolderOpen as LucideFolderOpen,
  Info as LucideInfo,
  Italic as LucideItalic,
  ListOrdered as LucideListOrdered,
  LoaderCircle as LucideLoaderCircle,
  MapPin as LucideMapPin,
  Minus as LucideMinus,
  Package as LucidePackage,
  PanelLeft as LucidePanelLeft,
  Pencil as LucidePencil,
  Plus as LucidePlus,
  Printer as LucidePrinter,
  Redo2 as LucideRedo2,
  Save as LucideSave,
  ShieldCheck as LucideShieldCheck,
  ShoppingBag as LucideShoppingBag,
  Tag as LucideTag,
  Timer as LucideTimer,
  Trash2 as LucideTrash2,
  TrendingUp as LucideTrendingUp,
  Truck as LucideTruck,
  Underline as LucideUnderline,
  Undo2 as LucideUndo2,
  X as LucideX,
  type LucideIcon,
} from 'lucide-react';
import type { ICON_SEMANTICS } from "../../lib/icon-semantics";
import { ThemedGlyph, type ThemeIconName } from "./icon";

type GlyphProps = Omit<SVGProps<SVGSVGElement>, 'name'> & {
  size?: number | string | undefined;
};
type GlyphName = ThemeIconName & keyof typeof ICON_SEMANTICS;
// Marked pure in vite.config.ts, so a glyph nothing renders drops with its artwork.
function themeGlyph<Name extends GlyphName>(
  name: Name,
  icon: LucideIcon,
  semantics: Pick<(typeof ICON_SEMANTICS)[Name], 'lucide' | 'phosphor'>,
) {
  const iconSet = { icons: { [name]: icon }, semantics: { [name]: semantics } };
  function ControlIcon({ size = 24, ...props }: GlyphProps) {
    return (
      <ThemedGlyph
        iconSet={iconSet}
        name={name}
        semantic
        width={size}
        height={size}
        {...props}
      />
    );
  }
  ControlIcon.displayName = `ThemedGlyph(${name})`;
  return ControlIcon;
}

export const Check = themeGlyph('check', LucideCheck, {
  lucide: 'Check',
  phosphor: 'Check',
});
export const ChevronDown = themeGlyph('chevronDown', LucideChevronDown, {
  lucide: 'ChevronDown',
  phosphor: 'CaretDown',
});
export const ChevronLeft = themeGlyph('chevronLeft', LucideChevronLeft, {
  lucide: 'ChevronLeft',
  phosphor: 'CaretLeft',
});
export const ChevronRight = themeGlyph('chevronRight', LucideChevronRight, {
  lucide: 'ChevronRight',
  phosphor: 'CaretRight',
});
export const Minus = themeGlyph('minus', LucideMinus, {
  lucide: 'Minus',
  phosphor: 'Minus',
});
export const Plus = themeGlyph('plus', LucidePlus, {
  lucide: 'Plus',
  phosphor: 'Plus',
});
export const X = themeGlyph('close', LucideX, {
  lucide: 'X',
  phosphor: 'X',
});
export const Info = themeGlyph('info', LucideInfo, {
  lucide: 'Info',
  phosphor: 'Info',
});
export const Bold = themeGlyph('bold', LucideBold, {
  lucide: 'Bold',
  phosphor: 'TextB',
});
export const Italic = themeGlyph('italic', LucideItalic, {
  lucide: 'Italic',
  phosphor: 'TextItalic',
});
export const Underline = themeGlyph('underline', LucideUnderline, {
  lucide: 'Underline',
  phosphor: 'TextUnderline',
});
export const Copy = themeGlyph('copy', LucideCopy, {
  lucide: 'Copy',
  phosphor: 'Copy',
});
export const Download = themeGlyph('download', LucideDownload, {
  lucide: 'Download',
  phosphor: 'DownloadSimple',
});
export const FilePlus = themeGlyph('filePlus', LucideFilePlus, {
  lucide: 'FilePlus',
  phosphor: 'FilePlus',
});
export const FolderOpen = themeGlyph('folderOpen', LucideFolderOpen, {
  lucide: 'FolderOpen',
  phosphor: 'FolderOpen',
});
export const Printer = themeGlyph('printer', LucidePrinter, {
  lucide: 'Printer',
  phosphor: 'Printer',
});
export const Save = themeGlyph('save', LucideSave, {
  lucide: 'Save',
  phosphor: 'FloppyDisk',
});
export const Undo2 = themeGlyph('undo', LucideUndo2, {
  lucide: 'Undo2',
  phosphor: 'ArrowCounterClockwise',
});
export const Redo2 = themeGlyph('redo', LucideRedo2, {
  lucide: 'Redo2',
  phosphor: 'ArrowClockwise',
});
export const ArrowUp = themeGlyph('arrowUp', LucideArrowUp, {
  lucide: 'ArrowUp',
  phosphor: 'ArrowUp',
});
export const CalendarPlus = themeGlyph('calendarPlus', LucideCalendarPlus, {
  lucide: 'CalendarPlus',
  phosphor: 'CalendarPlus',
});
export const CalendarDays = themeGlyph('calendarDays', LucideCalendarDays, {
  lucide: 'CalendarDays',
  phosphor: 'CalendarBlank',
});
export const MapPin = themeGlyph('mapPin', LucideMapPin, {
  lucide: 'MapPin',
  phosphor: 'MapPin',
});
export const Tag = themeGlyph('tag', LucideTag, {
  lucide: 'Tag',
  phosphor: 'Tag',
});
export const Package = themeGlyph('package', LucidePackage, {
  lucide: 'Package',
  phosphor: 'Package',
});
export const Truck = themeGlyph('truck', LucideTruck, {
  lucide: 'Truck',
  phosphor: 'Truck',
});
export const ListOrdered = themeGlyph('listOrdered', LucideListOrdered, {
  lucide: 'ListOrdered',
  phosphor: 'ListNumbers',
});
export const LoaderCircle = themeGlyph('loader', LucideLoaderCircle, {
  lucide: 'LoaderCircle',
  phosphor: 'CircleNotch',
});
export const Timer = themeGlyph('timer', LucideTimer, {
  lucide: 'Timer',
  phosphor: 'Timer',
});
export const BookOpen = themeGlyph('bookOpen', LucideBookOpen, {
  lucide: 'BookOpen',
  phosphor: 'BookOpen',
});
export const CheckCheck = themeGlyph('checkCheck', LucideCheckCheck, {
  lucide: 'CheckCheck',
  phosphor: 'Checks',
});
export const ShieldCheck = themeGlyph('shieldCheck', LucideShieldCheck, {
  lucide: 'ShieldCheck',
  phosphor: 'ShieldCheck',
});
export const TrendingUp = themeGlyph('trendingUp', LucideTrendingUp, {
  lucide: 'TrendingUp',
  phosphor: 'TrendUp',
});
export const ArrowRight = themeGlyph('arrowRight', LucideArrowRight, {
  lucide: 'ArrowRight',
  phosphor: 'ArrowRight',
});
export const CreditCard = themeGlyph('creditCard', LucideCreditCard, {
  lucide: 'CreditCard',
  phosphor: 'CreditCard',
});
export const FileText = themeGlyph('document', LucideFileText, {
  lucide: 'FileText',
  phosphor: 'FileText',
});
export const Pencil = themeGlyph('pencil', LucidePencil, {
  lucide: 'Pencil',
  phosphor: 'PencilSimple',
});
export const ShoppingBag = themeGlyph('shoppingBag', LucideShoppingBag, {
  lucide: 'ShoppingBag',
  phosphor: 'ShoppingBag',
});
export const Trash2 = themeGlyph('trash', LucideTrash2, {
  lucide: 'Trash2',
  phosphor: 'Trash',
});
export const PanelLeft = themeGlyph('panelLeft', LucidePanelLeft, {
  lucide: 'PanelLeft',
  phosphor: 'SidebarSimple',
});
