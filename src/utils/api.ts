export async function parseJsonResponse<T = Record<string, unknown>>(
  response: Response,
  fallbackError = "Erreur serveur inattendue."
): Promise<T> {
  const rawText = await response.text();
  const trimmed = rawText.trim();

  if (!trimmed) {
    if (!response.ok) {
      throw new Error(`${fallbackError} (HTTP ${response.status})`);
    }
    return {} as T;
  }

  if (trimmed.startsWith("<")) {
    if (response.status === 413) {
      throw new Error(
        "Le fichier envoyé dépasse la taille maximale autorisée par le serveur (28 Mo max)."
      );
    }
    if (response.status === 502 || response.status === 504) {
      throw new Error(
        "Le serveur a mis trop de temps à répondre. Essayez avec un fichier plus court ou moins de langues simultanées."
      );
    }
    throw new Error(
      `Réponse serveur invalide (page HTML reçue au lieu de JSON, statut ${response.status}). Rechargez la page puis réessayez.`
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(
      response.ok
        ? "Réponse JSON invalide reçue du serveur."
        : `${fallbackError} (HTTP ${response.status})`
    );
  }

  if (!response.ok) {
    const errObj = parsed as { error?: unknown; message?: unknown };
    const message =
      (typeof errObj?.error === "string" && errObj.error) ||
      (typeof errObj?.message === "string" && errObj.message) ||
      `${fallbackError} (HTTP ${response.status})`;
    throw new Error(message);
  }

  return parsed as T;
}

export async function readApiErrorMessage(
  response: Response,
  fallbackError = "Erreur serveur inattendue."
): Promise<string> {
  try {
    await parseJsonResponse(response, fallbackError);
    return fallbackError;
  } catch (err) {
    return err instanceof Error ? err.message : fallbackError;
  }
}
