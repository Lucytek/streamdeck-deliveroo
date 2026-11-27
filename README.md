<p align="center">
  <img src="https://raw.githubusercontent.com/Lucytek/streamdeck-deliveroo/main/assets/logo.png?v=2" alt="Logo Deliveroo Tracker" width="160">
</p>

# Deliveroo Tracker per Stream Deck

Plugin per Elgato Stream Deck che mostra su un tasto lo stato dell'ordine Deliveroo
in corso: stato (confermato, in preparazione, in consegna, in arrivo, consegnato),
minuti stimati all'arrivo e l'animazione dello stato presa dalla pagina di tracking.

Non usa API non pubbliche né salva credenziali: legge la pagina di tracking aperta in una
finestra del browser dedicata (profilo separato) tramite la porta di debug locale (DevTools Protocol).

## Funzionalità

- Stato dell'ordine e tempo stimato direttamente sul tasto, con colore per ogni fase
- Animazione GIF dello stato renderizzata sul tasto (144×144)
- Trova da solo i nuovi ordini nella lista ordini (controllo ogni minuto)
- Dopo la consegna torna al logo e alla lista ordini
- Modalità demo con stati finti a rotazione
- Nessuna dipendenza esterna: solo Node.js (incluso in Stream Deck)

## Requisiti

- Windows 10 o successivo
- Stream Deck 6.5 o successivo
- Uno tra Opera GX, Google Chrome o Microsoft Edge
- Un account Deliveroo (deliveroo.it)

## Installazione

1. Clona il repository:
   ```powershell
   git clone https://github.com/Lucytek/streamdeck-deliveroo.git
   ```
2. Collega la cartella del plugin alla cartella plugin di Stream Deck (link simbolico, così
   il plugin trova i suoi file accanto al progetto):
   ```powershell
   New-Item -ItemType Junction -Path "$env:APPDATA\Elgato\StreamDeck\Plugins\dev.local.deliveroo-tracker.sdPlugin" -Target "$PWD\streamdeck-deliveroo\dev.local.deliveroo-tracker.sdPlugin"
   ```
3. Riavvia Stream Deck e trascina l'azione **Deliveroo Tracker → Stato ordine** su un tasto.

## Uso

- **Prima pressione:** apre la finestra Deliveroo dedicata, ridotta a icona. La prima volta
  fai l'accesso a Deliveroo in quella finestra.
- **Pressioni successive:** portano la finestra in primo piano.
- Finché la finestra resta aperta il tasto si aggiorna da solo ogni 15 secondi.

Opzioni nelle impostazioni del tasto:
- *Apri la finestra Deliveroo già all'avvio di Stream Deck*
- *Modalità demo*

Quando non c'è nessun ordine il tasto mostra il logo del progetto. Facoltativo: metti un file
`logo.png` nella cartella principale del progetto per usare un'immagine tua al suo posto.

## Struttura

```
dev.local.deliveroo-tracker.sdPlugin/
  manifest.json      definizione del plugin
  bin/plugin.js      tutta la logica (WebSocket, DevTools, lettura stato, rendering)
  pi/pi.html         pannello impostazioni del tasto
  imgs/              icone
assets/
  logo.svg           logo del progetto (vettoriale)
  logo.png           logo del progetto (512×512)
```

Creati in locale e non inclusi nel repository: `browser-profile-*/` (sessione del browser),
`logs/` e l'eventuale `logo.png` personale.

## Disclaimer

Progetto personale e non ufficiale, non affiliato a Deliveroo né a Elgato.
Sviluppato da Lucytek.
