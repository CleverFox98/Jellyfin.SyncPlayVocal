# Installation

## Pré-requis
- Jellyfin 10.11.x
- Plugin compilé
- Serveur LiveKit opérationnel
- Accès au dossier plugin Jellyfin

## Dossier web de production
Les fichiers web doivent être copiés dans :

`C:\ProgramData\Jellyfin\Server\plugins\Jellyfin.SyncPlayVocal\web`

## Fichiers web nécessaires
- inject.js
- inject.css
- overlay.js
- overlay.css
- overlay.html
- signalr.min.js
- livekit-client.umd.js

## Configuration
Créer un fichier de configuration réel à partir de `config/appsettings.example.json` et remplacer uniquement les placeholders prévus :
- `PLACEYOUR_DOMAIN_HERE`
- `PLACEYOUR_JELLYFIN_URL_HERE`
- `PLACEYOUR_LIVEKIT_URL_HERE`
- `PLACEYOUR_API_KEY_HERE`
- `PLACEYOUR_API_SECRET_HERE`

## Notes
Le dossier de dev d’origine n’est pas entièrement à jour sur le front web.
Les fichiers web de référence sont ceux exportés depuis la production fonctionnelle.
