import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ForbiddenError, NotFoundError, ValidationError } from '../http/errors';
import { createMigratedDb, insertUser } from '../db/__fixtures__/test-db';
import type { AppDb } from '../db/connection';
import { DEMO_TICKETS, seedTickets } from '../db/seeds/tickets';
import { tickets } from '../db/schema';
import { ROLES } from '../permissions/codes';
import { ROLE_PERMISSIONS } from '../permissions/matrix';
import type { TicketActor } from './policy';
import { assignTicket, createTicket, getTicket, listTickets, updateTicketStatus } from './service';

// The HTTP tests (app/api/tickets/tickets.test.ts) prove the endpoints. These prove that the
// service does not trust whoever calls it: a route that forgot its permission gate, or a future
// caller that is not a route, must still not read, change or assign what the actor may not.
let db: AppDb;
let id: Record<string, string>;

beforeEach(async () => {
  db = await createMigratedDb();
  id = {
    manager1: await insertUser(db, { login: 'manager1', roleId: ROLES.MANAGER }),
    employee1: await insertUser(db, { login: 'employee1', roleId: ROLES.EMPLOYEE }),
    employee2: await insertUser(db, { login: 'employee2', roleId: ROLES.EMPLOYEE }),
    guest1: await insertUser(db, { login: 'guest1', roleId: ROLES.GUEST }),
    guest2: await insertUser(db, { login: 'guest2', roleId: ROLES.GUEST }),
  };
  await db.transaction(async (tx) => await seedTickets(tx));
});
afterEach(async () => await db.$client.end());

const actor = (login: string, roleId: keyof typeof ROLES): TicketActor => ({
  id: id[login] as string,
  permissions: ROLE_PERMISSIONS[ROLES[roleId]],
});
const manager = () => actor('manager1', 'MANAGER');
const employee1 = () => actor('employee1', 'EMPLOYEE');
const guest1 = () => actor('guest1', 'GUEST');
const noPermissions = (login: string): TicketActor => ({
  id: id[login] as string,
  permissions: [],
});

const stored = async () => await db.select().from(tickets).orderBy(tickets.id);
const thrownBy = async (action: () => Promise<unknown>) => {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
};

describe('listTickets', () => {
  const FIRST_PAGE = { limit: 20, offset: 0 };

  it('returns the actor’s tickets newest first, with the size of their whole list', async () => {
    const { items, total } = await listTickets(db, employee1(), FIRST_PAGE);

    expect(total).toBe(3);
    expect(items.map((ticket) => ticket.id)).toEqual([
      DEMO_TICKETS.manager1ToEmployee1.id,
      DEMO_TICKETS.employee1Own.id,
      DEMO_TICKETS.guest2ToEmployee1.id,
    ]);
  });

  it('fails closed: an actor with no permission gets an empty list, not every ticket', async () => {
    expect(await listTickets(db, noPermissions('manager1'), FIRST_PAGE)).toEqual({
      items: [],
      total: 0,
    });
  });
});

describe('createTicket', () => {
  it('makes the actor the creator, starts the ticket OPEN and leaves it unassigned', async () => {
    const created = await createTicket(db, guest1(), { title: 'Tytuł', description: 'Opis' });

    expect(created).toMatchObject({
      title: 'Tytuł',
      description: 'Opis',
      status: 'OPEN',
      createdByUserId: id.guest1,
      assignedToUserId: null,
    });
    expect(await stored()).toHaveLength(6);
  });
});

describe('getTicket', () => {
  it('answers a ticket the actor may not read exactly like one that does not exist', async () => {
    const someoneElses = await thrownBy(
      async () => await getTicket(db, guest1(), DEMO_TICKETS.guest2ToEmployee1.id),
    );
    const missing = await thrownBy(
      async () => await getTicket(db, guest1(), '00000000-0000-4000-8000-0000000000ff'),
    );

    expect(someoneElses).toBeInstanceOf(NotFoundError);
    expect(missing).toBeInstanceOf(NotFoundError);
    expect(someoneElses).toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      message: (missing as Error).message,
    });
  });

  it('answers an actor with no permission with "not found", never with the ticket', async () => {
    await expect(
      (async () =>
        await getTicket(db, noPermissions('manager1'), DEMO_TICKETS.guest1Unassigned.id))(),
    ).rejects.toThrow(NotFoundError);
  });
});

describe('updateTicketStatus', () => {
  it('refuses, and changes nothing, when the actor may read the ticket but not change it', async () => {
    const before = await stored();

    const error = await thrownBy(
      async () =>
        await updateTicketStatus(db, guest1(), DEMO_TICKETS.guest1Unassigned.id, 'RESOLVED'),
    );

    expect(error).toBeInstanceOf(ForbiddenError);
    expect(await stored()).toEqual(before);
  });

  it('says "not found" before "forbidden" when the actor may not even read the ticket', async () => {
    await expect(
      (async () =>
        await updateTicketStatus(db, guest1(), DEMO_TICKETS.guest2ToEmployee1.id, 'RESOLVED'))(),
    ).rejects.toThrow(NotFoundError);
  });

  it('rolls back: a refused change leaves no half-written row', async () => {
    const before = await stored();

    await expect(
      (async () =>
        await updateTicketStatus(db, employee1(), DEMO_TICKETS.employee1Own.id, 'RESOLVED'))(),
    ).rejects.toThrow(ForbiddenError);

    expect(await stored()).toEqual(before);
  });
});

describe('assignTicket', () => {
  it('refuses an actor without tickets:assign before looking at the ticket at all', async () => {
    const before = await stored();

    const onExisting = await thrownBy(
      async () =>
        await assignTicket(
          db,
          employee1(),
          DEMO_TICKETS.guest1Unassigned.id,
          id.employee2 as string,
        ),
    );
    const onMissing = await thrownBy(
      async () =>
        await assignTicket(
          db,
          employee1(),
          '00000000-0000-4000-8000-0000000000ff',
          id.employee2 as string,
        ),
    );

    expect(onExisting).toBeInstanceOf(ForbiddenError);
    expect(onMissing).toBeInstanceOf(ForbiddenError); // not NotFoundError: it must not reveal anything
    expect(await stored()).toEqual(before);
  });

  it('refuses an actor with no permission at all', async () => {
    await expect(
      (async () =>
        await assignTicket(
          db,
          noPermissions('manager1'),
          DEMO_TICKETS.guest1Unassigned.id,
          id.employee1 as string,
        ))(),
    ).rejects.toThrow(ForbiddenError);
  });

  it('assigns to an active Employee and reports a 400 for anyone else, with one fixed detail', async () => {
    const assigned = await assignTicket(
      db,
      manager(),
      DEMO_TICKETS.guest1Unassigned.id,
      id.employee2 as string,
    );
    expect(assigned.assignedToUserId).toBe(id.employee2);

    const error = await thrownBy(
      async () =>
        await assignTicket(db, manager(), DEMO_TICKETS.guest1Unassigned.id, id.guest2 as string),
    );
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toMatchObject({ details: { assignedToUserId: 'NOT_AN_ACTIVE_EMPLOYEE' } });
  });
});
