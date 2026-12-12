export const EXTENDED_CALL_GAME_KINDS = ['light-islands', 'echo-crossing'] as const;
export const CALL_GAME_KINDS = ['tic-tac-toe', 'connect-four', 'trivia', 'gomoku', 'take-away', 'reversi', 'hex', 'dots-boxes', ...EXTENDED_CALL_GAME_KINDS] as const;
export type CallGameKind = typeof CALL_GAME_KINDS[number];

export function isExtendedCallGame(kind: CallGameKind): boolean {
  return EXTENDED_CALL_GAME_KINDS.some(candidate => candidate === kind);
}
