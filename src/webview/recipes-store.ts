/** What the Recipes tab reads and changes. The host backs it with the recipe store; tests with a fake. */
export interface RecipeVersionView {
  version: number;
  body: unknown;
  reason: string;
  source: string;
  /** Written by the harness on its own. */
  auto: boolean;
  at: string;
}

export interface RecipeOp {
  op: string;
  /** Folder the recipe lives at; '' = machine. */
  scope: string;
  commands: string[];
  sources: string[];
  lastVerified: string | null;
  trust: string;
  pinned: boolean;
  /** Oldest first. */
  history: RecipeVersionView[];
}

export interface RecipesStore {
  list(): Promise<RecipeOp[]>;
  pin(op: string, scope: string, pinned: boolean): Promise<void>;
  revert(op: string, scope: string, version: number): Promise<void>;
  /** Goes through the trial before it lands. */
  edit(op: string, scope: string, body: string): Promise<void>;
}
