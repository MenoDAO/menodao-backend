import { DoctorWhatsappService } from './doctor-whatsapp.service';

const actor = { staffId: 'staff', clinicId: 'clinic' };

function setup() {
  const session = {
    updatedAt: new Date(),
    activeUntil: new Date(Date.now() + 60_000),
    visitId: 'aaaaaaaa-0000-0000-0000-000000000000',
    draft: 'Clinician documented their assessment.',
    draftSource: 'WHATSAPP_TEXT',
    draftRef: 'aabbccdd',
  };
  const db = {
    doctorBotSession: {
      findUnique: jest.fn().mockResolvedValue(session),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    doctorVisitNote: { create: jest.fn().mockResolvedValue({}) },
    visit: { findFirst: jest.fn().mockResolvedValue({ id: session.visitId }) },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
  };
  db.$transaction.mockImplementation((work) => work(db));
  const transcription = { transcribeAudio: jest.fn() };
  const config = { get: jest.fn() };
  return {
    db,
    session,
    transcription,
    service: new DoctorWhatsappService(
      db as never,
      config as never,
      transcription as never,
    ),
  };
}

it('requires a current authenticated session and a matching draft reference', async () => {
  const { db, service, session } = setup();
  await expect(
    service.handleText(actor, 'save note 12345678'),
  ).resolves.toMatch(/save reference/);
  db.doctorBotSession.findUnique.mockResolvedValue({
    ...session,
    activeUntil: new Date(0),
  });
  await service.handleText(actor, 'save note aabbccdd');
  expect(db.doctorVisitNote.create).not.toHaveBeenCalled();
});

it('saves the signed-off note only for the assigned, consented visit', async () => {
  const { db, service, session } = setup();
  await expect(
    service.handleText(actor, 'save note aabbccdd'),
  ).resolves.toMatch(/Saved the note/);
  expect(db.visit.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        staffId: 'staff',
        hasConsent: true,
        status: 'OPEN',
        appointment: { is: { clinicId: 'clinic', doctorId: null } },
      }),
    }),
  );
  expect(db.doctorVisitNote.create).toHaveBeenCalledWith({
    data: {
      visitId: session.visitId,
      staffId: 'staff',
      body: session.draft,
      source: 'WHATSAPP_TEXT',
    },
  });
  db.visit.findFirst.mockResolvedValueOnce(null);
  await service.handleText(actor, 'save note aabbccdd');
  expect(db.doctorVisitNote.create).toHaveBeenCalledTimes(1);
});

it('does not download or transcribe voice while the pilot flag is off', async () => {
  const { service, db, session, transcription } = setup();
  db.doctorBotSession.findUnique.mockResolvedValue({ ...session, draft: null });
  const download = jest.fn();
  await expect(service.handleVoice(actor, download)).resolves.toMatch(
    /Use text/,
  );
  expect(download).not.toHaveBeenCalled();
  expect(transcription.transcribeAudio).not.toHaveBeenCalled();
});

it('leaves ordinary voice messages alone outside doctor mode', async () => {
  const { service, db } = setup();
  db.doctorBotSession.findUnique.mockResolvedValue(null);
  const download = jest.fn();
  await expect(service.handleVoice(actor, download)).resolves.toBeNull();
  expect(download).not.toHaveBeenCalled();
});

describe('matchSender provider authorization', () => {
  function pilotSetup(instance: string, provider = 'flaresend') {
    const db = {
      staffUser: {
        findFirst: jest.fn().mockResolvedValue({ clinicId: 'clinic' }),
      },
      botWhatsappInstance: {
        findFirst: jest.fn().mockResolvedValue({ id: 'row' }),
      },
    };
    const values: Record<string, string> = {
      BOT_DOCTOR_PILOT_STAFF_ID: 'staff',
      BOT_DOCTOR_PILOT_PHONE: '254712345678',
      BOT_DOCTOR_PILOT_INSTANCE: instance,
      BOT_WHATSAPP_PROVIDER: provider,
    };
    const config = { get: (key: string) => values[key] };
    return {
      db,
      service: new DoctorWhatsappService(
        db as never,
        config as never,
        {} as never,
      ),
    };
  }

  it('accepts the exact registered OpenWA session named by the pilot', async () => {
    const { db, service } = pilotSetup('openwa:s1');
    await expect(
      service.matchSender('254712345678', 'openwa:s1'),
    ).resolves.toEqual({ staffId: 'staff', clinicId: 'clinic' });
    expect(db.botWhatsappInstance.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { provider: 'openwa', providerId: 'openwa:s1' },
      }),
    );
  });

  it('refuses any other OpenWA session, even a registered one', async () => {
    const { db, service } = pilotSetup('openwa:s1');
    await expect(
      service.matchSender('254712345678', 'openwa:s2'),
    ).resolves.toBeNull();
    expect(db.botWhatsappInstance.findFirst).not.toHaveBeenCalled();
  });

  it('refuses the pilot session when it is not registered', async () => {
    const { db, service } = pilotSetup('openwa:s1');
    db.botWhatsappInstance.findFirst.mockResolvedValue(null);
    await expect(
      service.matchSender('254712345678', 'openwa:s1'),
    ).resolves.toBeNull();
  });

  it('keeps FlareSend pilots on the active FlareSend instance only', async () => {
    const { db, service } = pilotSetup('fs-1');
    await service.matchSender('254712345678', 'fs-1');
    expect(db.botWhatsappInstance.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { provider: 'flaresend', providerId: 'fs-1', isActive: true },
      }),
    );
    const waboxapp = pilotSetup('fs-1', 'waboxapp');
    await expect(
      waboxapp.service.matchSender('254712345678', 'fs-1'),
    ).resolves.toBeNull();
  });
});
