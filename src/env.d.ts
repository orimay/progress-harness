/// <reference types="vite/client" />

declare module '*.vue' {
  import type { DefineComponent } from 'vue';
  // `{}` is Vue's own shape for a component with no declared props or emits — the SFC shim in
  // every Vue project. A `Record<string, never>` here would reject components that do have props.
  // oxlint-disable-next-line typescript/no-empty-object-type, typescript/no-explicit-any
  const component: DefineComponent<{}, {}, any>;
  export default component;
}
