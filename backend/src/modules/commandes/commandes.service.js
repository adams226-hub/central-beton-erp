const { calculerBesoinsCommande, recalculerMarge, genererReferenceCommande } = require('../../utils/calculations');
const { emitToUser, emitToRole } = require('../../config/socket');
const { envoyerNotifValidation, envoyerEmail } = require('../../utils/email');
const logger = require('../../config/logger');
const prisma = require('../../config/prisma');
const parametresService = require('../parametres/parametres.service');
const { notifierCommande } = require('../../../whatsapp');

// Ordre du workflow de validation (3 étapes)
// Secrétaire → Chef de site → Assistant Comptable → VALIDÉE
// Le Chef Comptable a les mêmes permissions que le PDG (peut valider/rejeter n'importe quelle étape)
// mais n'est plus une étape obligatoire du circuit.
const WORKFLOW = {
  EN_ATTENTE_SECRETAIRE:           { next: 'EN_ATTENTE_CHEF_SITE',              role: 'SECRETAIRE',          etape: 1 },
  EN_ATTENTE_CHEF_SITE:            { next: 'EN_ATTENTE_ASSISTANT_COMPTABLE',    role: 'CHEF_DE_SITE',        etape: 2 },
  EN_ATTENTE_ASSISTANT_COMPTABLE:  { next: 'VALIDEE',                           role: 'ASSISTANT_COMPTABLE', etape: 3 },
  // Conservé pour les commandes déjà bloquées à cette étape avant le changement de circuit — plus jamais atteinte par de nouvelles commandes.
  EN_ATTENTE_CHEF_COMPTABLE:       { next: 'VALIDEE',                           role: 'CHEF_COMPTABLE',      etape: 4 },
};

const listerCommandes = async (user, filters = {}) => {
  const where = {};
  if (filters.statut) where.statut = filters.statut;
  if (filters.search) {
    where.OR = [
      { nomClient: { contains: filters.search, mode: 'insensitive' } },
      { reference: { contains: filters.search, mode: 'insensitive' } },
      { adresseChantier: { contains: filters.search, mode: 'insensitive' } },
    ];
  }
  // Secrétaire : voit ses propres commandes + toutes les commandes actives du workflow
  if (user.role === 'SECRETAIRE') {
    where.OR = [
      { createdById: user.id },
      { statut: { in: ['EN_ATTENTE_SECRETAIRE', 'VALIDEE', 'EN_PRODUCTION', 'LIVREE', 'REJETEE', 'ANNULEE'] } },
    ];
  }

  const [commandes, total] = await prisma.$transaction([
    prisma.commande.findMany({
      where,
      include: {
        createdBy: { select: { nom: true, prenom: true, role: true } },
        formulation: { select: { nom: true, typeBeton: true } },
        validations: { include: { valideur: { select: { nom: true, prenom: true, role: true } } } },
      },
      orderBy: { createdAt: 'desc' },
      take: filters.limit ? parseInt(filters.limit) : 50,
      skip: filters.page ? (parseInt(filters.page) - 1) * (parseInt(filters.limit) || 50) : 0,
    }),
    prisma.commande.count({ where }),
  ]);

  return { commandes, total, page: filters.page || 1 };
};

const getCommande = async (id) => {
  const commande = await prisma.commande.findUnique({
    where: { id },
    include: {
      createdBy: { select: { nom: true, prenom: true, role: true, email: true } },
      formulation: true,
      validations: {
        include: { valideur: { select: { nom: true, prenom: true, role: true } } },
        orderBy: { createdAt: 'asc' },
      },
      livraisons: {
        select: {
          id: true, reference: true, statut: true,
          volumePlanifie: true, volumeReel: true,
          heureDepart: true, heureArrivee: true,
          chauffeur: true,
          toupie: { select: { nom: true, code: true } },
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
      },
      paiements: {
        select: {
          id: true, reference: true, statut: true,
          montant: true, modePaiement: true,
          dateEcheance: true, datePaiement: true,
          notes: true, createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
      },
    },
  });
  if (!commande) throw Object.assign(new Error('Commande introuvable'), { statusCode: 404 });
  return commande;
};

const _calculsExclus = (calculs) => {
  const {
    fraisRestauration, fraisLoyer, fraisImpots, fraisAutresCharges,
    coutCiment, coutTransportCiment, coutSable, coutGravier515, coutGravier1525, coutPowerflow,
    coutHydrofuge, coutRetardateur, coutAccelerateur,
    totalHydrofuge, totalRetardateur, totalAccelerateur,
    gasoilGroupeL, gasoilToupieL, gasoilChargeurL, gasoilPompeL, prixGasoil, prixTransportCiment,
    amortToupieRate, amortToupieH, amortToupieF,
    amortPompeRate, amortPompeH, amortPompeF,
    amortCentraleRate, amortCentraleH, amortCentraleF,
    amortGroupeRate, amortGroupeH, amortGroupeF,
    amortChargeuseRate, amortChargeuseH, amortChargeuseF,
    nbRepas, prixRepas,
    fraisSupp,
    montantRemise, montantApresRemise,
    ...rest
  } = calculs;
  return { rest, montantApresRemise };
};

const VERROU_NUMERO_PROFORMA = 724001;

// Compteur propre aux proformas : dernier numéro attribué + 1. Au tout premier passage,
// il démarre après le plus grand numéro des anciennes proformas (tiré des références)
// pour ne jamais redonner un numéro déjà envoyé à un client.
const prochainNumeroProforma = async (tx) => {
  const { _max } = await tx.commande.aggregate({ _max: { numeroProforma: true } });
  if (_max.numeroProforma) return _max.numeroProforma + 1;

  const anciennes = await tx.commande.findMany({ select: { reference: true } });
  const dernier = anciennes.reduce((max, { reference }) => {
    const n = parseInt(reference.split('-').pop(), 10);
    return Number.isNaN(n) ? max : Math.max(max, n);
  }, 0);
  return dernier + 1;
};

const creerCommande = async (data, userId) => {
  const params = await parametresService.get();
  const cmdOptions = { includePersonnel: data.includePersonnel, includeRestauration: data.includeRestauration, fraisPeage: data.fraisPeage, autresFrais: data.autresFrais };
  const reference = await genererReferenceCommande(prisma);

  const isMulti = Array.isArray(data.lignes) && data.lignes.length > 1;

  let calculsDB, montantFinal, volumeTotal, typeBetonPrincipal, formulationPrincipale, lignesStockees;
  let calculsSnapshot = null;

  if (isMulti) {
    // ── Calcul par ligne ────────────────────────────────────────────────────
    const lignesCalculees = [];
    const somme = {};

    for (const ligne of data.lignes) {
      const f = ligne.formulationId
        ? await prisma.formulation.findUnique({ where: { id: ligne.formulationId } })
        : await prisma.formulation.findFirst({ where: { typeBeton: ligne.typeBeton, isActive: true } });
      if (!f) throw Object.assign(new Error(`Formulation introuvable pour ${ligne.typeBeton}`), { statusCode: 400 });

      const c = calculerBesoinsCommande(parseFloat(ligne.volumeBeton), f, parseFloat(ligne.montant) || 0, data.distanceLivraison || 0, params, 0, cmdOptions);
      lignesCalculees.push({ typeBeton: ligne.typeBeton, volumeBeton: parseFloat(ligne.volumeBeton), formulationId: f.id, montant: parseFloat(ligne.montant) || 0, prixM3: ligne.prixM3 || null });

      // Sommer les champs numériques DB
      const { rest } = _calculsExclus(c);
      for (const [k, v] of Object.entries(rest)) {
        if (typeof v === 'number') somme[k] = (somme[k] || 0) + v;
      }
    }

    volumeTotal = data.lignes.reduce((s, l) => s + parseFloat(l.volumeBeton || 0), 0);
    montantFinal = data.lignes.reduce((s, l) => s + parseFloat(l.montant || 0), 0);
    typeBetonPrincipal = data.lignes[0].typeBeton;
    formulationPrincipale = lignesCalculees[0].formulationId;
    calculsDB = somme;
    lignesStockees = lignesCalculees;

  } else {
    // ── Commande mono-ligne (logique existante) ─────────────────────────────
    const formulation = data.formulationId
      ? await prisma.formulation.findUnique({ where: { id: data.formulationId } })
      : await prisma.formulation.findFirst({ where: { typeBeton: data.typeBeton, isActive: true } });
    if (!formulation) throw Object.assign(new Error('Formulation introuvable pour ce type de béton'), { statusCode: 400 });

    const calculs = calculerBesoinsCommande(data.volumeBeton, formulation, data.montantCommande || 0, data.distanceLivraison || 0, params, data.remisePct || 0, cmdOptions);
    const { rest, montantApresRemise } = _calculsExclus(calculs);

    volumeTotal = parseFloat(data.volumeBeton);
    montantFinal = montantApresRemise > 0 ? montantApresRemise : (data.montantCommande ? parseFloat(data.montantCommande) : null);
    typeBetonPrincipal = data.typeBeton;
    formulationPrincipale = formulation.id;
    calculsDB = rest;
    lignesStockees = null;
    calculsSnapshot = {
      ...calculs,
      prixCiment:      formulation.prixCiment,
      prixSable:       formulation.prixSable,
      prixGravier515:  formulation.prixGravier515,
      prixGravier1525: formulation.prixGravier1525,
      prixPowerflow:   formulation.prixPowerflow,
      prixHydrofuge:   formulation.prixHydrofuge,
    };
  }

  // Numéro de proforma attribué dans la même transaction que la création : verrou pour
  // les créations simultanées, et aucun numéro consommé si la création échoue (pas de trou).
  const commande = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${VERROU_NUMERO_PROFORMA})`;
    const numeroProforma = await prochainNumeroProforma(tx);
    return tx.commande.create({
      data: {
        reference,
        numeroProforma,
        nomClient: data.nomClient,
        telephone: data.telephone,
        adresseChantier: data.adresseChantier,
        ifu: data.ifu || null,
        rccm: data.rccm || null,
        regimeImposition: data.regimeImposition || null,
        volumeBeton: volumeTotal,
        typeBeton: typeBetonPrincipal,
        ...(data.dateLivraison ? { dateLivraison: new Date(data.dateLivraison) } : {}),
        observations: data.observations,
        statut: 'EN_ATTENTE_SECRETAIRE',
        formulationId: formulationPrincipale,
        createdById: userId,
        montantCommande: montantFinal,
        remisePct: data.remisePct ? parseFloat(data.remisePct) : 0,
        distanceLivraison: data.distanceLivraison ? parseFloat(data.distanceLivraison) : 0,
        includePersonnel:    data.includePersonnel    !== undefined ? data.includePersonnel    : true,
        includeRestauration: data.includeRestauration !== undefined ? data.includeRestauration : true,
        fraisPeage:   data.fraisPeage   !== undefined ? parseFloat(data.fraisPeage)   : 0,
        autresFrais:  data.autresFrais  !== undefined ? parseFloat(data.autresFrais)  : 0,
        autresFraisLabel: data.autresFraisLabel || null,
        useRetardateur:  data.useRetardateur  !== undefined ? Boolean(data.useRetardateur)  : false,
        useAccelerateur: data.useAccelerateur !== undefined ? Boolean(data.useAccelerateur) : false,
        useHydrofuge:    data.useHydrofuge    !== undefined ? Boolean(data.useHydrofuge)    : false,
        ...(lignesStockees ? { lignes: lignesStockees } : {}),
        ...(calculsSnapshot ? { calculsSnapshot } : {}),
        ...calculsDB,
      },
      include: { createdBy: { select: { nom: true, prenom: true } }, formulation: true },
    });
  });

  // Journal
  await prisma.activite.create({
    data: { userId, type: 'CREATION_COMMANDE', action: `Commande créée : ${reference}`, details: { commandeId: commande.id } },
  });

  // Notifier les secrétaires
  await notifierRole('SECRETAIRE', commande, 'NOUVELLE_COMMANDE', `Nouvelle commande à valider : ${reference}`);

  // Notifier les utilisateurs internes via WhatsApp
  notifierCommande(commande).catch((e) => logger.warn(`[WhatsApp] notif commande echec: ${e.message}`));

  logger.info(`Commande créée : ${reference} par ${userId}`);
  return commande;
};

const modifierCommande = async (id, data, userId) => {
  const commande = await prisma.commande.findUnique({ where: { id } });
  if (!commande) throw Object.assign(new Error('Commande introuvable'), { statusCode: 404 });

  if (!['BROUILLON', 'EN_ATTENTE_SECRETAIRE', 'REJETEE'].includes(commande.statut)) {
    throw Object.assign(new Error('Cette commande ne peut plus être modifiée'), { statusCode: 400 });
  }

  let calculsDB = {};
  let montantApresRemiseCalc = 0;
  let formulationUtilisee = null;
  let calculsSnapshot = null;
  let params = null;
  if (data.volumeBeton || data.formulationId) {
    const formulation = await prisma.formulation.findUnique({
      where: { id: data.formulationId || commande.formulationId },
    });
    if (formulation) {
      formulationUtilisee = formulation;
      params = await parametresService.get();
      const calculsComplets = calculerBesoinsCommande(
        data.volumeBeton || commande.volumeBeton,
        formulation,
        data.montantCommande || 0,
        data.distanceLivraison !== undefined ? data.distanceLivraison : (commande.distanceLivraison || 0),
        params,
        data.remisePct !== undefined ? data.remisePct : (commande.remisePct || 0),
        { includePersonnel: data.includePersonnel, includeRestauration: data.includeRestauration, fraisPeage: data.fraisPeage, autresFrais: data.autresFrais }
      );
      calculsSnapshot = {
        ...calculsComplets,
        prixCiment:      formulation.prixCiment,
        prixSable:       formulation.prixSable,
        prixGravier515:  formulation.prixGravier515,
        prixGravier1525: formulation.prixGravier1525,
        prixPowerflow:   formulation.prixPowerflow,
        prixHydrofuge:   formulation.prixHydrofuge,
      };
      const {
        fraisRestauration, fraisLoyer, fraisImpots, fraisAutresCharges,
        coutCiment, coutTransportCiment, coutSable, coutGravier515, coutGravier1525, coutPowerflow,
        coutHydrofuge, coutRetardateur, coutAccelerateur,
        totalHydrofuge, totalRetardateur, totalAccelerateur,
        gasoilGroupeL, gasoilToupieL, gasoilChargeurL, gasoilPompeL, prixGasoil, prixTransportCiment,
        amortToupieRate, amortToupieH, amortToupieF,
        amortPompeRate, amortPompeH, amortPompeF,
        amortCentraleRate, amortCentraleH, amortCentraleF,
        amortGroupeRate, amortGroupeH, amortGroupeF,
        amortChargeuseRate, amortChargeuseH, amortChargeuseF,
        nbRepas, prixRepas,
        fraisSupp, montantRemise, montantApresRemise,
        ...rest
      } = calculsComplets;
      calculsDB = rest;
      montantApresRemiseCalc = montantApresRemise || 0;
    }
  }

  // Le formulaire ne renvoie que le montant béton : on rajoute les services annexes
  // appliqués depuis la proforma (location pompe…) pour ne pas les perdre.
  const montantBetonSaisi = montantApresRemiseCalc > 0 ? montantApresRemiseCalc : (data.montantCommande ? parseFloat(data.montantCommande) : 0);
  const montantAnnexes = commande.montantAnnexes || 0;
  let montantFinal = montantBetonSaisi;
  if (montantBetonSaisi > 0 && montantAnnexes !== 0) {
    montantFinal = montantBetonSaisi + montantAnnexes;
    const coutTotal = calculsDB.coutTotal ?? commande.coutTotal ?? 0;
    const { fraisImpots, ...marge } = recalculerMarge(montantFinal, coutTotal, params || await parametresService.get());
    Object.assign(calculsDB, marge);
    if (calculsSnapshot) Object.assign(calculsSnapshot, marge, { fraisImpots });
  }

  const updated = await prisma.commande.update({
    where: { id },
    data: {
      ...(data.nomClient && { nomClient: data.nomClient }),
      ...(data.telephone && { telephone: data.telephone }),
      ...(data.adresseChantier && { adresseChantier: data.adresseChantier }),
      ...(data.ifu !== undefined && { ifu: data.ifu || null }),
      ...(data.rccm !== undefined && { rccm: data.rccm || null }),
      ...(data.regimeImposition !== undefined && { regimeImposition: data.regimeImposition || null }),
      ...(data.volumeBeton && { volumeBeton: parseFloat(data.volumeBeton) }),
      ...(data.typeBeton && { typeBeton: data.typeBeton }),
      ...(formulationUtilisee && { formulationId: formulationUtilisee.id }),
      ...(data.dateLivraison && { dateLivraison: new Date(data.dateLivraison) }),
      ...(data.observations !== undefined && { observations: data.observations }),
      ...(montantFinal > 0 ? { montantCommande: montantFinal } : {}),
      ...(data.remisePct !== undefined && { remisePct: parseFloat(data.remisePct) || 0 }),
      ...(data.distanceLivraison !== undefined && { distanceLivraison: parseFloat(data.distanceLivraison) }),
      ...(data.useRetardateur  !== undefined && { useRetardateur:  Boolean(data.useRetardateur) }),
      ...(data.useAccelerateur !== undefined && { useAccelerateur: Boolean(data.useAccelerateur) }),
      ...(data.useHydrofuge    !== undefined && { useHydrofuge:    Boolean(data.useHydrofuge) }),
      ...(calculsSnapshot && { calculsSnapshot }),
      ...calculsDB,
    },
  });

  await prisma.activite.create({
    data: { userId, type: 'MODIFICATION_COMMANDE', action: `Commande modifiée : ${commande.reference}`, details: { commandeId: id } },
  });

  return updated;
};

// Applique le total de la proforma enregistrée comme nouveau montant de vente.
// La différence avec le montant béton est stockée en services annexes.
const appliquerProforma = async (id, userId) => {
  const commande = await prisma.commande.findUnique({ where: { id } });
  if (!commande) throw Object.assign(new Error('Commande introuvable'), { statusCode: 404 });

  if (['LIVREE', 'ANNULEE'].includes(commande.statut)) {
    throw Object.assign(new Error('Commande livrée ou annulée : le montant ne peut plus être modifié'), { statusCode: 400 });
  }

  const lignes = Array.isArray(commande.proformaLignes) ? commande.proformaLignes : [];
  const totalProforma = Math.round(lignes.reduce((s, l) => s + (parseFloat(l.montant) || 0), 0));
  if (totalProforma <= 0) {
    throw Object.assign(new Error('Aucune proforma enregistrée pour cette commande'), { statusCode: 400 });
  }

  const ancienMontant = commande.montantCommande || 0;
  const montantPaye = commande.montantPaye || 0;
  if (montantPaye > 0 && montantPaye >= ancienMontant) {
    throw Object.assign(new Error('Commande déjà soldée : le montant ne peut plus être modifié'), { statusCode: 400 });
  }

  const montantBeton = ancienMontant - (commande.montantAnnexes || 0);
  const montantAnnexes = totalProforma - montantBeton;
  const params = await parametresService.get();
  const { fraisImpots, ...marge } = recalculerMarge(totalProforma, commande.coutTotal || 0, params);

  const updated = await prisma.commande.update({
    where: { id },
    data: {
      montantCommande: totalProforma,
      montantAnnexes,
      montantRestant: Math.max(0, totalProforma - montantPaye),
      ...marge,
      ...(commande.calculsSnapshot ? { calculsSnapshot: { ...commande.calculsSnapshot, ...marge, fraisImpots } } : {}),
    },
  });

  await prisma.activite.create({
    data: {
      userId,
      type: 'MODIFICATION_COMMANDE',
      action: `Montant de vente mis à jour depuis la proforma : ${commande.reference} (${ancienMontant} → ${totalProforma} FCFA)`,
      details: { commandeId: id, ancienMontant, nouveauMontant: totalProforma, montantAnnexes },
    },
  });

  logger.info(`Proforma appliquée : ${commande.reference} ${ancienMontant} → ${totalProforma} par ${userId}`);
  return updated;
};

const validerCommande = async (commandeId, valideurId, commentaire) => {
  const commande = await prisma.commande.findUnique({ where: { id: commandeId } });
  if (!commande) throw Object.assign(new Error('Commande introuvable'), { statusCode: 404 });

  const etapeActuelle = WORKFLOW[commande.statut];
  if (!etapeActuelle) throw Object.assign(new Error('Cette commande ne peut pas être validée'), { statusCode: 400 });

  const valideur = await prisma.user.findUnique({ where: { id: valideurId } });
  if (valideur.role !== etapeActuelle.role && !['PDG', 'CHEF_COMPTABLE', 'SECRETAIRE'].includes(valideur.role)) {
    throw Object.assign(new Error(`Seul un ${etapeActuelle.role} peut valider à cette étape`), { statusCode: 403 });
  }

  // L'Assistant Comptable doit avoir saisi au moins un paiement avant de pouvoir valider (dernière étape du circuit)
  if (etapeActuelle.role === 'ASSISTANT_COMPTABLE') {
    const nbPaiements = await prisma.paiement.count({ where: { commandeId } });
    if (nbPaiements === 0) {
      throw Object.assign(new Error('Il faut enregistrer un paiement avant de valider cette commande'), { statusCode: 400 });
    }
  }

  const [, updatedCommande] = await prisma.$transaction([
    prisma.validation.create({
      data: {
        commandeId,
        valideurId,
        role: valideur.role,
        statut: 'APPROUVE',
        commentaire,
        etape: etapeActuelle.etape,
      },
    }),
    prisma.commande.update({
      where: { id: commandeId },
      data: { statut: etapeActuelle.next },
    }),
  ]);

  await prisma.activite.create({
    data: { userId: valideurId, type: 'VALIDATION_COMMANDE', action: `Commande validée (étape ${etapeActuelle.etape}) : ${commande.reference}`, details: { commandeId } },
  });

  // Quand la dernière étape (Assistant Comptable) valide → commande VALIDÉE → la production peut démarrer
  if (etapeActuelle.next === 'VALIDEE') {
    await notifierUser(commande.createdById, commande, 'COMMANDE_VALIDEE', `Commande ${commande.reference} validée — prête pour production !`);
    await notifierRole('OPERATEUR', commande, 'COMMANDE_VALIDEE', `Nouvelle commande validée : ${commande.reference} — ${commande.volumeBeton} m³ de ${commande.typeBeton}`);
    await notifierRole('CHEF_DE_SITE', commande, 'COMMANDE_VALIDEE', `Commande ${commande.reference} validée — prête pour production`);
    // PDG est notifié mais sa validation n'est pas requise
    await notifierRole('PDG', commande, 'COMMANDE_VALIDEE', `Commande ${commande.reference} validée et prête pour production (${commande.volumeBeton} m³)`);
  } else {
    const nextRole = WORKFLOW[etapeActuelle.next]?.role;
    if (nextRole) {
      await notifierRole(nextRole, commande, 'VALIDATION_REQUISE', `Validation requise (étape ${WORKFLOW[etapeActuelle.next].etape}) : ${commande.reference}`, etapeActuelle.next);
    }
  }

  return updatedCommande;
};

const rejeterCommande = async (commandeId, valideurId, motif) => {
  const commande = await prisma.commande.findUnique({ where: { id: commandeId } });
  if (!commande) throw Object.assign(new Error('Commande introuvable'), { statusCode: 404 });

  if (!motif) throw Object.assign(new Error('Motif de rejet obligatoire'), { statusCode: 400 });

  const etape = WORKFLOW[commande.statut];
  if (!etape) throw Object.assign(new Error('Cette commande ne peut pas être rejetée'), { statusCode: 400 });

  const valideur = await prisma.user.findUnique({ where: { id: valideurId } });
  const rolesAutorisesRejet = [etape.role, 'PDG', 'CHEF_COMPTABLE', 'SECRETAIRE'];
  if (!rolesAutorisesRejet.includes(valideur.role)) {
    throw Object.assign(new Error(`Seul un ${etape.role} peut rejeter à cette étape`), { statusCode: 403 });
  }

  await prisma.$transaction([
    prisma.validation.create({
      data: {
        commandeId,
        valideurId,
        role: valideur.role,
        statut: 'REJETE',
        commentaire: motif,
        etape: etape?.etape || 0,
      },
    }),
    prisma.commande.update({
      where: { id: commandeId },
      data: { statut: 'REJETEE' },
    }),
  ]);

  await notifierUser(commande.createdById, commande, 'COMMANDE_REJETEE', `Commande ${commande.reference} rejetée : ${motif}`);

  await prisma.activite.create({
    data: { userId: valideurId, type: 'REJET_COMMANDE', action: `Commande rejetée : ${commande.reference} - ${motif}`, details: { commandeId } },
  });

  return { success: true };
};

// Annulation : la commande est conservée (statut ANNULEE) pour garder une numérotation
// continue des références — la suppression définitive est réservée au PDG.
const annulerCommande = async (commandeId, userId, motif) => {
  const commande = await prisma.commande.findUnique({
    where: { id: commandeId },
    include: { paiements: true, livraisons: true },
  });
  if (!commande) throw Object.assign(new Error('Commande introuvable'), { statusCode: 404 });

  if (!motif || !motif.trim()) throw Object.assign(new Error("Motif d'annulation obligatoire"), { statusCode: 400 });

  if (['ANNULEE', 'LIVREE'].includes(commande.statut)) {
    throw Object.assign(new Error(`Une commande ${commande.statut === 'LIVREE' ? 'livrée' : 'déjà annulée'} ne peut pas être annulée`), { statusCode: 400 });
  }

  const paiementsPayes = commande.paiements.filter((p) => ['PAYE', 'PARTIEL'].includes(p.statut));
  if (paiementsPayes.length > 0) {
    throw Object.assign(new Error(`Impossible d'annuler : ${paiementsPayes.length} paiement(s) déjà encaissé(s) sur cette commande.`), { statusCode: 400 });
  }

  const livraisonsActives = commande.livraisons.filter((l) => l.statut !== 'ANNULEE');
  if (livraisonsActives.length > 0) {
    throw Object.assign(new Error(`Impossible d'annuler : ${livraisonsActives.length} livraison(s) en cours ou planifiée(s). Annulez d'abord les livraisons.`), { statusCode: 400 });
  }

  await prisma.$transaction([
    // Les échéances non encaissées n'ont plus lieu d'être
    prisma.paiement.updateMany({
      where: { commandeId, statut: { in: ['EN_ATTENTE', 'RETARD'] } },
      data: { statut: 'ANNULE' },
    }),
    prisma.commande.update({
      where: { id: commandeId },
      data: { statut: 'ANNULEE' },
    }),
  ]);

  if (commande.createdById !== userId) {
    await notifierUser(commande.createdById, commande, 'INFO', `Commande ${commande.reference} annulée : ${motif}`);
  }

  await prisma.activite.create({
    data: {
      userId,
      type: 'AUTRE',
      action: `Commande annulée : ${commande.reference} - ${motif}`,
      details: { commandeId, reference: commande.reference, ancienStatut: commande.statut, motif },
    },
  });

  logger.info(`Commande annulée : ${commande.reference} par ${userId}`);
  return { success: true };
};

const getStatistiques = async () => {
  const [total, enAttente, validees, rejetees, enProduction, livrees] = await prisma.$transaction([
    prisma.commande.count(),
    prisma.commande.count({ where: { statut: { in: ['EN_ATTENTE_SECRETAIRE', 'EN_ATTENTE_CHEF_SITE', 'EN_ATTENTE_ASSISTANT_COMPTABLE', 'EN_ATTENTE_CHEF_COMPTABLE', 'EN_ATTENTE_PDG'] } } }),
    prisma.commande.count({ where: { statut: 'VALIDEE' } }),
    prisma.commande.count({ where: { statut: 'REJETEE' } }),
    prisma.commande.count({ where: { statut: 'EN_PRODUCTION' } }),
    prisma.commande.count({ where: { statut: 'LIVREE' } }),
  ]);

  const chiffreAffaires = await prisma.commande.aggregate({
    where: { statut: { in: ['VALIDEE', 'EN_PRODUCTION', 'LIVREE'] } },
    _sum: { montantCommande: true, coutTotal: true, margePrevisionnelle: true },
  });

  const commandesMois = await prisma.commande.findMany({
    where: { createdAt: { gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1) }, statut: { not: 'ANNULEE' } },
    select: { volumeBeton: true, montantCommande: true, statut: true },
  });

  return {
    total, enAttente, validees, rejetees, enProduction, livrees,
    chiffreAffaires: chiffreAffaires._sum.montantCommande || 0,
    coutTotal: chiffreAffaires._sum.coutTotal || 0,
    margeTotale: chiffreAffaires._sum.margePrevisionnelle || 0,
    commandesMois: commandesMois.length,
    volumeMois: commandesMois.reduce((s, c) => s + c.volumeBeton, 0),
  };
};

const ETAPE_LABELS = {
  EN_ATTENTE_CHEF_SITE:           'Étape 2 — Chef de site',
  EN_ATTENTE_ASSISTANT_COMPTABLE: 'Étape 3 — Assistant Comptable',
  EN_ATTENTE_CHEF_COMPTABLE:      'Étape 4 — Chef Comptable',
  EN_ATTENTE_PDG:                 'Étape 5 — PDG',
};

const notifierRole = async (role, commande, type, message, etapeStatut = null) => {
  const users = await prisma.user.findMany({ where: { role, isActive: true } });
  for (const u of users) {
    const notif = await prisma.notification.create({
      data: { userId: u.id, commandeId: commande.id, titre: type, message, type },
    });
    emitToUser(u.id, 'notification:nouvelle', notif);
    // Email si type validation requise
    if (type === 'VALIDATION_REQUISE' && u.email && etapeStatut) {
      const etapeLabel = ETAPE_LABELS[etapeStatut] || 'Validation';
      envoyerNotifValidation(u.email, `${u.prenom} ${u.nom}`, commande, etapeLabel).catch(() => {});
    }
  }
};

const notifierUser = async (userId, commande, type, message) => {
  const notif = await prisma.notification.create({
    data: { userId, commandeId: commande.id, titre: type, message, type },
  });
  emitToUser(userId, 'notification:nouvelle', notif);
  // Email d'information
  const u = await prisma.user.findUnique({ where: { id: userId } });
  if (u?.email) {
    const sujets = { COMMANDE_VALIDEE: 'Commande validée', COMMANDE_REJETEE: 'Commande rejetée', INFO: 'Commande annulée' };
    envoyerEmail(u.email, `${u.prenom} ${u.nom}`, sujets[type] || 'Commande', message).catch(() => {});
  }
};

module.exports = { listerCommandes, getCommande, creerCommande, modifierCommande, appliquerProforma, validerCommande, rejeterCommande, annulerCommande, getStatistiques };
