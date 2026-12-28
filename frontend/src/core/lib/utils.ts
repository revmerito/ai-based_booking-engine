import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { API_BASE_URL } from "@/core/api/baseUrl";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function getImageUrl(path: string | null | undefined) {
  if (!path) return '';
  if (path.startsWith('http') || path.startsWith('blob:') || path.startsWith('data:')) return path;

  // If we have a configured absolute API URL, prepend it
  const apiUrl = API_BASE_URL;
  if (apiUrl && apiUrl.startsWith('http')) {
    try {
      const url = new URL(apiUrl);
      return `${url.origin}${path}`;
    } catch (e) {
      return path;
    }
  }

  // Otherwise treat as relative (relying on proxy)
  return path;
}
