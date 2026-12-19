export const config = {
  mode: 'clean',
};

export function setMode(mode: string): void {
  config.mode = mode;
}
