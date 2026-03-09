# Jellyfin SyncPlay Vocal

Plugin expérimental pour ajouter un **chat vocal synchronisé à SyncPlay** dans **Jellyfin**, avec une architecture basée sur **SignalR** et **LiveKit**.

> **Projet publié en source visible pour usage personnel uniquement.**  
> Seuls les placeholders de configuration prévus à cet effet peuvent être modifiés.  
> Merci de lire **`LICENSE.txt`** avant toute utilisation.





---
### Mise à jour du 10/03/2026:
Une amélioration a été ajoutée pour mieux prendre en charge **Chrome sur Android**.
Le flux de connexion au vocal demande maintenant explicitement l’autorisation d’accès au microphone avant la connexion audio, ce qui permet de corriger les cas où Android ne déclenchait pas correctement la demande de permission micro. 
> Remarque : cette amélioration concerne **Chrome Android (et autre navigateur web android)**. 

> L’application Jellyfin Android peut encore présenter des limitations concernant l’accès au microphone via l’overlay.
---




## Aperçu

Jellyfin SyncPlay Vocal ajoute une couche de communication vocale en temps réel autour des sessions SyncPlay.

Objectif du projet :
- permettre aux participants d’un SyncPlay de rejoindre un vocal associé ;
- afficher un overlay web avec les participants ;
- gérer des rôles simples comme **owner** et **admin** ;
- proposer des actions de modération de base ;
- fonctionner sur plusieurs environnements compatibles web.

Architecture générale :
- **Jellyfin** : point d’intégration principal ;
- **SignalR** : signalisation et synchronisation des états ;
- **LiveKit** : transport audio temps réel.

---

## Fonctionnalités actuellement disponibles

À ce jour, les éléments suivants sont annoncés comme fonctionnels :

- Overlay web
- iPhone Safari
- App iOS
- macOS
- Rôles **owner / admin**
- **Kick**
- **Mute / unmute global**
- **Transfert de propriété**
- **Avatars**
- **Audio vocal**

---

## Limitations connues

- Le **volume individuel** n’est pas fiable sur **iOS / macOS Safari**
- L’**overlay** n’est pas injecté dans **Jellyfin Media Player**

---

## Structure du dépôt

```text
src/        Code source du plugin
src/Web/    Fichiers web finaux
config/     Configuration d’exemple
docs/       Documentation complémentaire
