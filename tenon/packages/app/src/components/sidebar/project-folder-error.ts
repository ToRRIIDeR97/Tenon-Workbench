import { SecondBrainRequestError } from "@/features/second-brain/client"

type LinkErrorKey =
  | "secondBrain.sidebar.addProject.error.invalidFolder"
  | "secondBrain.sidebar.addProject.error.overlapsWorkspace"
  | "secondBrain.sidebar.addProject.error.protectedFolder"

type DeleteErrorKey =
  | "secondBrain.sidebar.removeProject.error.threadsRunning"
  | "secondBrain.sidebar.removeProject.error.containsProject"
  | "secondBrain.sidebar.removeProject.error.protectedFolder"
  | "secondBrain.sidebar.removeProject.error.trashFailed"

const linkReasons = new Map<string, LinkErrorKey>([
  ["invalid_folder", "secondBrain.sidebar.addProject.error.invalidFolder"],
  ["overlaps_workspace", "secondBrain.sidebar.addProject.error.overlapsWorkspace"],
  ["protected_folder", "secondBrain.sidebar.addProject.error.protectedFolder"],
])

const deleteReasons = new Map<string, DeleteErrorKey>([
  ["threads_running", "secondBrain.sidebar.removeProject.error.threadsRunning"],
  ["contains_project", "secondBrain.sidebar.removeProject.error.containsProject"],
  ["protected_folder", "secondBrain.sidebar.removeProject.error.protectedFolder"],
  ["overlaps_workspace", "secondBrain.sidebar.removeProject.error.protectedFolder"],
  ["trash_failed", "secondBrain.sidebar.removeProject.error.trashFailed"],
])

export function deleteProjectErrorKey(cause: unknown) {
  const reason = cause instanceof SecondBrainRequestError ? cause.reason : undefined
  return (reason ? deleteReasons.get(reason) : undefined) ?? "common.requestFailed"
}

export function linkFolderErrorKey(cause: unknown) {
  const reason = cause instanceof SecondBrainRequestError ? cause.reason : undefined
  return (reason ? linkReasons.get(reason) : undefined) ?? "common.requestFailed"
}
