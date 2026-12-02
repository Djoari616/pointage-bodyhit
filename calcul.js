/**
 * Moteur de calcul POINTAGE BODYHIT
 * Utilisé à l'identique par la web app (navigateur) et par Google Apps Script (copié en Calcul.gs).
 * Aucune dépendance. Heure de La Réunion = UTC+4 toute l'année (pas d'heure d'été).
 */
var Calcul = (function () {
  var OFFSET_MS = 4 * 3600 * 1000;
  var CONTRAT_MIN = 35 * 60;
  var SEUIL_50_MIN = 8 * 60; // 36e à 43e heure : +25 %, au-delà : +50 % (taux légal par défaut)
  var COEF_ROUTE = 1.3;      // distance à vol d'oiseau x 1,3 quand la distance routière n'est pas connue

  var CLUBS = [
    { id: 'SD', nom: 'Saint-Denis', adresse: '57 rue Mac Auliffe, 97400 Saint-Denis', lat: -20.876930, lon: 55.454066 },
    { id: 'SA', nom: 'Saint-André', adresse: '556 rue Andropolis, 97440 Saint-André', lat: -20.963844, lon: 55.662225 },
    { id: 'LP', nom: 'La Possession', adresse: '22 bis rue Sarda Garriga, 97419 La Possession', lat: -20.930288, lon: 55.333326 },
    { id: 'SG', nom: 'Saint-Gilles', adresse: '205 av. du Général de Gaulle, 97434 Saint-Gilles-les-Bains', lat: -21.053529, lon: 55.224567 },
    { id: 'SP', nom: 'Saint-Pierre', adresse: '59 rue Victor le Vigoureux, 97410 Saint-Pierre', lat: -21.338320, lon: 55.474779 },
    { id: 'LT', nom: 'Le Tampon', adresse: '16 rue du Dr Henri Roussel, 97430 Le Tampon', lat: -21.280530, lon: 55.513433 }
  ];

  // Distances routières entre clubs en km (OpenStreetMap / OSRM, moyenne aller-retour, décembre 2026)
  var KM_CLUBS = {
    SD: { SA: 27.0, LP: 16.4, SG: 36.5, SP: 79.2, LT: 86.0 },
    SA: { LP: 43.2, SG: 63.2, SP: 72.7, LT: 62.9 },
    LP: { SG: 21.4, SP: 64.1, LT: 71.0 },
    SG: { SP: 52.6, LT: 59.4 },
    SP: { LT: 9.7 }
  };

  var MISSIONS = ['Pilotage / contrôle', 'Remplacement', 'Audit', 'Formation', 'Coaching EMS',
    'Séance d\'essai', 'Action commerciale', 'Réunion', 'Événement', 'Autre'];

  var LIBELLES = {
    DEPART_DOMICILE: 'Départ domicile',
    ARRIVEE: 'Arrivée',
    PAUSE: 'Début pause',
    REPRISE: 'Fin pause',
    DEPART: 'Départ',
    RETOUR_DOMICILE: 'Retour domicile',
    HS_DEMANDE: 'Heures sup demandées par'
  };

  /* ---------- Outils date ---------- */

  function cleJour(t) { return new Date(t + OFFSET_MS).toISOString().slice(0, 10); }
  function heureLocale(t) { return new Date(t + OFFSET_MS).toISOString().slice(11, 16); }

  function lundiDe(dateStr) {
    var d = new Date(dateStr + 'T00:00:00Z');
    var dow = (d.getUTCDay() + 6) % 7; // 0 = lundi
    d.setUTCDate(d.getUTCDate() - dow);
    return d.toISOString().slice(0, 10);
  }

  function ajouterJours(dateStr, n) {
    var d = new Date(dateStr + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }

  /** Semaine ISO, ex. "2026-S49" */
  function cleSemaine(dateStr) {
    var d = new Date(dateStr + 'T00:00:00Z');
    var dow = (d.getUTCDay() + 6) % 7;
    d.setUTCDate(d.getUTCDate() - dow + 3); // jeudi de la semaine
    var annee = d.getUTCFullYear();
    var premierJeudi = new Date(Date.UTC(annee, 0, 4));
    premierJeudi.setUTCDate(premierJeudi.getUTCDate() - ((premierJeudi.getUTCDay() + 6) % 7) + 3);
    var semaine = 1 + Math.round((d - premierJeudi) / (7 * 86400000));
    return annee + '-S' + (semaine < 10 ? '0' : '') + semaine;
  }

  function hhmm(min) {
    var s = min < 0 ? '-' : '';
    min = Math.abs(Math.round(min));
    return s + Math.floor(min / 60) + ':' + ('0' + (min % 60)).slice(-2);
  }

  /* ---------- Lieux et distances ---------- */

  function club(nom) {
    for (var i = 0; i < CLUBS.length; i++) if (CLUBS[i].nom === nom) return CLUBS[i];
    return null;
  }

  function haversineKm(a, b) {
    var R = 6371, rad = Math.PI / 180;
    var dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
    var x = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.sqrt(x));
  }

  /** Club le plus proche d'une position GPS : { club, distanceM }. `perso` = positions recalibrées {SD:{lat,lon}} */
  function clubProche(lat, lon, perso) {
    var best = null;
    CLUBS.forEach(function (c) {
      var p = (perso && perso[c.id]) || c;
      var d = haversineKm({ lat: lat, lon: lon }, p) * 1000;
      if (!best || d < best.distanceM) best = { club: c, distanceM: Math.round(d) };
    });
    return best;
  }

  /** Position d'un point : domicile, club (coordonnées fixes) ou GPS de l'événement pour un « autre lieu » */
  function position(ev, reglages) {
    if (!ev) return null;
    if (ev.type === 'DEPART_DOMICILE' || ev.type === 'RETOUR_DOMICILE') {
      var dom = reglages && reglages.domicile;
      return dom && dom.lat != null ? { id: 'DOM', lat: dom.lat, lon: dom.lon } : null;
    }
    var c = club(ev.lieu);
    if (c) return c;
    return ev.lat != null ? { id: null, lat: ev.lat, lon: ev.lon } : null;
  }

  function km(a, b) {
    if (!a || !b) return null;
    if (a.id && b.id && a.id !== 'DOM' && b.id !== 'DOM') {
      if (a.id === b.id) return 0;
      var m = (KM_CLUBS[a.id] && KM_CLUBS[a.id][b.id]) || (KM_CLUBS[b.id] && KM_CLUBS[b.id][a.id]);
      if (m != null) return m;
    }
    return Math.round(haversineKm(a, b) * COEF_ROUTE * 10) / 10;
  }

  /* ---------- Calcul par jour ---------- */

  function actifs(evts) {
    return evts.filter(function (e) { return e && !e.supprime && e.type !== 'HS_DEMANDE'; })
      .slice().sort(function (a, b) { return a.t - b.t; });
  }

  /**
   * @param evts       événements {id, t (ms), type, lieu, mission, lat, lon, ...}
   * @param reglages   { domicile: {lat, lon} }
   * @param maintenant (optionnel, ms) : une présence ou pause encore ouverte aujourd'hui est comptée jusqu'à cet instant
   */
  function calculerJours(evts, reglages, maintenant) {
    var parJour = {};
    actifs(evts).forEach(function (e) {
      var k = cleJour(e.t);
      (parJour[k] = parJour[k] || []).push(e);
    });
    var aujourdhui = maintenant ? cleJour(maintenant) : null;

    return Object.keys(parJour).sort().map(function (date) {
      var j = {
        date: date, travailMin: 0, presenceMin: 0, trajetProMin: 0, pauseMin: 0,
        kmPro: 0, kmDomicile: 0, parcours: [], segments: [], anomalies: [],
        parLieu: {}, parMission: {}, enCours: null
      };
      var arrivee = null;     // ARRIVEE en cours (dans un lieu)
      var precedent = null;   // dernier point quitté (DEPART ou DEPART_DOMICILE)
      var pause = null;

      function fermerPresence(tFin, raison) {
        var min = (tFin - arrivee.t) / 60000;
        j.presenceMin += min;
        j.parLieu[arrivee.lieu] = (j.parLieu[arrivee.lieu] || 0) + min;
        var mis = arrivee.mission || 'Non précisée';
        j.parMission[mis] = (j.parMission[mis] || 0) + min;
        j.segments.push({ type: 'presence', lieu: arrivee.lieu, mission: arrivee.mission, debut: arrivee.t, fin: tFin, min: min, ouvert: raison === 'en cours' });
        if (raison === 'oubli') j.anomalies.push('Départ de ' + arrivee.lieu + ' non pointé (fermé à ' + heureLocale(tFin) + ')');
        arrivee = null;
      }

      function trajet(depuis, ev) {
        var dist = km(position(depuis, reglages), position(ev, reglages));
        var domicile = depuis.type === 'DEPART_DOMICILE' || ev.type === 'RETOUR_DOMICILE';
        var min = (ev.t - depuis.t) / 60000;
        if (dist == null) j.anomalies.push('Km inconnus entre ' + (depuis.lieu || 'domicile') + ' et ' + (ev.lieu || 'domicile') + (domicile ? ' (enregistre ton domicile dans Réglages)' : ''));
        if (domicile) j.kmDomicile += dist || 0;
        else { j.kmPro += dist || 0; j.trajetProMin += min; }
        j.segments.push({ type: domicile ? 'trajet_domicile' : 'trajet', de: depuis.lieu || 'Domicile', vers: ev.lieu || 'Domicile', debut: depuis.t, fin: ev.t, min: min, km: dist });
      }

      parJour[date].forEach(function (ev) {
        switch (ev.type) {
          case 'DEPART_DOMICILE':
            if (arrivee) fermerPresence(ev.t, 'oubli');
            precedent = ev;
            break;
          case 'ARRIVEE':
            if (arrivee) {
              if (arrivee.lieu === ev.lieu) { j.anomalies.push('Arrivée à ' + ev.lieu + ' pointée deux fois'); return; }
              fermerPresence(ev.t, 'oubli');
            } else if (precedent) {
              trajet(precedent, ev);
            }
            arrivee = ev;
            precedent = null;
            if (j.parcours[j.parcours.length - 1] !== ev.lieu) j.parcours.push(ev.lieu);
            break;
          case 'DEPART':
            if (!arrivee) { j.anomalies.push('Départ de ' + (ev.lieu || '?') + ' sans arrivée pointée'); precedent = ev; return; }
            var lieu = arrivee.lieu;
            fermerPresence(ev.t);
            precedent = { type: 'DEPART', t: ev.t, lieu: lieu, lat: ev.lat, lon: ev.lon };
            break;
          case 'RETOUR_DOMICILE':
            if (arrivee) {
              var l = arrivee.lieu;
              fermerPresence(ev.t, 'oubli');
              precedent = { type: 'DEPART', t: ev.t, lieu: l };
            }
            if (precedent) trajet(precedent, ev);
            precedent = null;
            break;
          case 'PAUSE':
            if (pause) j.anomalies.push('Pause commencée deux fois');
            pause = ev;
            break;
          case 'REPRISE':
            if (!pause) { j.anomalies.push('Fin de pause sans début'); return; }
            j.pauseMin += (ev.t - pause.t) / 60000;
            j.segments.push({ type: 'pause', debut: pause.t, fin: ev.t, min: (ev.t - pause.t) / 60000 });
            pause = null;
            break;
        }
      });

      var live = date === aujourdhui;
      if (pause) {
        if (live) { j.pauseMin += (maintenant - pause.t) / 60000; j.enCours = { type: 'pause', depuis: pause.t }; }
        else j.anomalies.push('Fin de pause non pointée');
      }
      if (arrivee) {
        if (live) {
          if (!j.enCours) j.enCours = { type: 'presence', lieu: arrivee.lieu, mission: arrivee.mission, depuis: arrivee.t };
          fermerPresence(maintenant, 'en cours');
        } else {
          j.anomalies.push('Départ de ' + arrivee.lieu + ' non pointé : présence non comptée');
          j.segments.push({ type: 'presence', lieu: arrivee.lieu, mission: arrivee.mission, debut: arrivee.t, fin: null, min: 0 });
        }
      } else if (precedent && live && !j.enCours) {
        j.enCours = { type: 'trajet', de: precedent.lieu || 'Domicile', depuis: precedent.t };
      }

      j.kmPro = Math.round(j.kmPro * 10) / 10;
      j.kmDomicile = Math.round(j.kmDomicile * 10) / 10;
      j.travailMin = Math.max(0, j.presenceMin + j.trajetProMin - j.pauseMin);
      return j;
    });
  }

  /* ---------- Semaines et mois ---------- */

  function fusion(cible, source) {
    Object.keys(source).forEach(function (k) { cible[k] = (cible[k] || 0) + source[k]; });
  }

  function parSemaine(jours, evts) {
    var demandes = {};
    (evts || []).forEach(function (e) {
      if (e && e.type === 'HS_DEMANDE' && !e.supprime && e.semaine) {
        (demandes[e.semaine] = demandes[e.semaine] || []).push(e.note);
      }
    });
    var map = {};
    jours.forEach(function (j) {
      var lundi = lundiDe(j.date);
      var s = map[lundi] = map[lundi] || {
        cle: cleSemaine(j.date), du: lundi, au: ajouterJours(lundi, 6),
        travailMin: 0, kmPro: 0, kmDomicile: 0, nbJours: 0, parLieu: {}, parMission: {}
      };
      s.travailMin += j.travailMin;
      s.kmPro += j.kmPro;
      s.kmDomicile += j.kmDomicile;
      if (j.travailMin > 0) s.nbJours++;
      fusion(s.parLieu, j.parLieu);
      fusion(s.parMission, j.parMission);
    });
    return Object.keys(map).sort().map(function (k) {
      var s = map[k];
      s.kmPro = Math.round(s.kmPro * 10) / 10;
      s.kmDomicile = Math.round(s.kmDomicile * 10) / 10;
      s.ecartMin = s.travailMin - CONTRAT_MIN;
      s.hsMin = Math.max(0, s.ecartMin);
      s.hs25Min = Math.min(s.hsMin, SEUIL_50_MIN);
      s.hs50Min = s.hsMin - s.hs25Min;
      s.demandePar = (demandes[s.cle] || []).filter(Boolean).join(' ; ');
      return s;
    });
  }

  /** Mois : heures et km des jours du mois ; heures sup = semaines qui se terminent (dimanche) dans le mois */
  function parMois(jours, semaines) {
    var map = {};
    function m(cle) {
      return map[cle] = map[cle] || { cle: cle, travailMin: 0, hsMin: 0, kmPro: 0, kmDomicile: 0, nbJours: 0, parLieu: {}, parMission: {} };
    }
    jours.forEach(function (j) {
      var x = m(j.date.slice(0, 7));
      x.travailMin += j.travailMin;
      x.kmPro += j.kmPro;
      x.kmDomicile += j.kmDomicile;
      if (j.travailMin > 0) x.nbJours++;
      fusion(x.parLieu, j.parLieu);
      fusion(x.parMission, j.parMission);
    });
    (semaines || []).forEach(function (s) { m(s.au.slice(0, 7)).hsMin += s.hsMin; });
    return Object.keys(map).sort().map(function (k) {
      map[k].kmPro = Math.round(map[k].kmPro * 10) / 10;
      map[k].kmDomicile = Math.round(map[k].kmDomicile * 10) / 10;
      return map[k];
    });
  }

  /**
   * Pointage en un geste (raccourci iOS / bouton Action) : devine le bon pointage d'après l'état du jour et la position.
   * @param demande 'AUTO' (arrivée/départ/domicile selon le contexte) ou 'PAUSE' (début/fin de pause)
   * @return { type, lieu } ou { erreur }
   */
  var RAYON_CLUB_M = 500, RAYON_DOMICILE_M = 300;
  function deciderPointage(evts, demande, lat, lon, reglages, maintenant) {
    var jour = cleJour(maintenant);
    var duJour = actifs(evts).filter(function (e) { return cleJour(e.t) === jour; });
    var lieuCourant = null, enPause = false, dernier = duJour[duJour.length - 1];
    duJour.forEach(function (e) {
      if (e.type === 'ARRIVEE') lieuCourant = e.lieu;
      if (e.type === 'DEPART' || e.type === 'RETOUR_DOMICILE' || e.type === 'DEPART_DOMICILE') lieuCourant = null;
      if (e.type === 'PAUSE') enPause = true;
      if (e.type === 'REPRISE') enPause = false;
    });

    if (demande === 'PAUSE') return { type: enPause ? 'REPRISE' : 'PAUSE', lieu: lieuCourant || '' };
    if (enPause) return { type: 'REPRISE', lieu: lieuCourant || '' };

    var gpsOk = isFinite(lat) && isFinite(lon);
    var proche = gpsOk ? clubProche(lat, lon, reglages && reglages.clubsPerso) : null;
    var clubIci = proche && proche.distanceM <= RAYON_CLUB_M ? proche.club.nom : null;
    var dom = reglages && reglages.domicile;
    var chezMoi = gpsOk && dom && dom.lat != null && haversineKm({ lat: lat, lon: lon }, dom) * 1000 <= RAYON_DOMICILE_M;

    if (lieuCourant) {
      if (clubIci && clubIci !== lieuCourant) return { type: 'ARRIVEE', lieu: clubIci }; // départ précédent oublié
      if (chezMoi) return { type: 'RETOUR_DOMICILE' };                                   // départ du club oublié
      return { type: 'DEPART', lieu: lieuCourant };
    }
    if (clubIci) return { type: 'ARRIVEE', lieu: clubIci };
    if (chezMoi) {
      var journeeFinie = !dernier || dernier.type === 'RETOUR_DOMICILE';
      return { type: journeeFinie ? 'DEPART_DOMICILE' : 'RETOUR_DOMICILE' };
    }
    if (!gpsOk) return { erreur: 'Position GPS introuvable' };
    return { erreur: 'Aucun club à moins de ' + RAYON_CLUB_M + ' m (le plus proche : ' + proche.club.nom + ', ' +
      (proche.distanceM / 1000).toFixed(1) + ' km)' + (dom ? '' : '. Domicile pas encore enregistré dans l\'app') + '. Pointe depuis l\'app pour un autre lieu.' };
  }

  function formatRepartition(obj) {
    return Object.keys(obj).sort(function (a, b) { return obj[b] - obj[a]; })
      .map(function (k) { return k + ' ' + hhmm(obj[k]); }).join(' · ');
  }

  return {
    CLUBS: CLUBS, MISSIONS: MISSIONS, LIBELLES: LIBELLES, CONTRAT_MIN: CONTRAT_MIN,
    cleJour: cleJour, heureLocale: heureLocale, lundiDe: lundiDe, ajouterJours: ajouterJours, cleSemaine: cleSemaine,
    hhmm: hhmm, club: club, clubProche: clubProche, haversineKm: haversineKm, km: km, position: position,
    calculerJours: calculerJours, parSemaine: parSemaine, parMois: parMois, formatRepartition: formatRepartition,
    deciderPointage: deciderPointage
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Calcul;
