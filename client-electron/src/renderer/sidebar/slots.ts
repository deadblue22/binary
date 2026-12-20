// Mount points in the sidebar column for other packages.
//
//   usageFooter.value = UsageFooter;   // the usage package's component, under the list (Views/UsageFooter)

import { signal } from '@preact/signals';
import type { ComponentType } from 'preact';

export const usageFooter = signal<ComponentType | null>(null);
