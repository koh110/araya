export function dailyModelRunLimitLabel(maxRunsPerDay: number | null): string {
  if (maxRunsPerDay === null) {
    return "不明";
  }
  return maxRunsPerDay === 0 ? "制限なし" : `${maxRunsPerDay}回`;
}
