/** Build-time settings of the plugin. */
interface ImportMetaEnv {
  readonly VITE_ASIDE_ORIGIN?: string;
  readonly VITE_ASIDE_MODE?: 'live' | 'replay';
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
