import { view } from '@forge/bridge';

/** Keeps data-color-mode on <html> in step with the host. Without it the light palette applies. */
export async function followHostTheme(): Promise<void> {
  try {
    await view.theme.enable();
  } catch {
    // The host offers no theming here.
  }
}
