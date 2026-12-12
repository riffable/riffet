// Bundled as a classic script for the opaque frame. Only UI primitives belong here:
// the plugin must never receive a workbench context, API client or store.
import { parseSelection } from '@/lib/models';
import { ModelPicker } from './ModelPicker';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { IconArrowLeft, IconChevronRight, IconPlus, IconTrash2, IconX } from '@/components/icons';
import { Button, buttonVariants } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge, EmptyState, Field, Input, Segmented, Select, Spinner, StatusDot, Switch, Textarea, UnderlineTabs } from '@/components/ui/controls';
import { Progress } from '@/components/ui/progress';
import { ListRow } from '@/components/ui/list-row';
import { Tip, TooltipProvider } from '@/components/ui/tooltip';
import { SettingsGroup, SettingsLinkRow, SettingsRow } from '../../app/settings/SettingsLayout';

Object.defineProperty(window, 'riffetUI', { value: Object.freeze({
  createElement, createRoot, parseSelection, ModelPicker, Progress, StatusDot, Badge, Button, buttonVariants, Checkbox, EmptyState, Field, Input, ListRow, Segmented, Select,
  SettingsGroup, SettingsLinkRow, SettingsRow, Spinner, Switch, Textarea, Tip, TooltipProvider, UnderlineTabs,
  IconArrowLeft, IconChevronRight, IconPlus, IconTrash2, IconX,
}) });
