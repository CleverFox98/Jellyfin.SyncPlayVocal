# Jellyfin SyncPlay Vocal

> Projet publié en source visible pour usage personnel uniquement.  
> Seuls les placeholders de configuration peuvent être modifiés.

Plugin expérimental pour ajouter un vocal synchronisé à SyncPlay via Jellyfin + SignalR + LiveKit.

## Fonctionne actuellement
- Overlay web
- iPhone Safari
- app iOS
- macOS
- rôles owner/admin
- kick
- mute / unmute global
- transfert de propriété
- avatars
- audio vocal

## Limitations connues
- Volume individuel non fiable sur iOS / macOS Safari
- Overlay non injecté dans Jellyfin Media Player

## Structure
- `src/` : code source plugin
- `src/Web/` : fichiers web finaux
- `config/` : configuration d’exemple
- `docs/` : documentation

## Configuration autorisée
Les seules modifications autorisées sont le remplacement des placeholders prévus à cet effet, notamment :
- `PLACEYOUR_DOMAIN_HERE`
- `PLACEYOUR_JELLYFIN_URL_HERE`
- `PLACEYOUR_LIVEKIT_URL_HERE`
- `PLACEYOUR_API_KEY_HERE`
- `PLACEYOUR_API_SECRET_HERE`

## Déploiement
Les fichiers web actifs doivent être copiés dans le dossier plugin Jellyfin.

## Important
- Ne jamais versionner de secrets, tokens, IP privées ou URLs personnelles.
- Lire `LICENSE.txt` avant toute utilisation.
- Voir `NOTICE.txt` pour le rappel rapide des droits et interdictions.

## Auteur
Auteur : **Clever_Fox**
