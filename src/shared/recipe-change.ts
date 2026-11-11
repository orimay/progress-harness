/** How every recipe text field is written: for a person to read on the board without effort. */
export const RECIPE_MARKDOWN_RULE =
  'Text fields = Markdown person reads easily: one short lead line, then numbered list "1." one step per line, ' +
  'sub-bullets for detail, backticks for commands and paths. Never one long line of "1) 2)".';

/** The user's words, filed as a message, asking an agent to change one recipe. Caveman, no tool names. */
export function recipeChangeRequest(op: string, scope: string, words: string): string {
  return (
    `${recipeChangeMarker(op)}${scope || 'machine level'}) as user asks below. ` +
    'Read it first, write whole new body, prove it by trial before it saves. ' +
    `${RECIPE_MARKDOWN_RULE}\n\nUser asks:\n${words}`
  );
}

/** The opening every change request starts with: how the board finds it again in the inbox and in tasks. */
export const recipeChangeMarker = (op: string): string => `Change recipe "${op}" (`;
