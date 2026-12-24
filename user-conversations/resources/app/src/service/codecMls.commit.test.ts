import { expect, test } from 'vitest'

import { Activity } from '../as/activity'
import { Actor } from '../as/actor'
import { type EncryptedGroup } from '../model/group'
import { CodecMls } from './codecMls'
import { cipherSuiteImplementation, newKeyPackage } from './cryptography'
import { type IController, type IDelivery, type IDirectory } from './interfaces'
import { FakeDatabase } from './testHarness'

// These tests run real MLS between devices: a member commits an Add for a device whose key
// the other members have never seen, and the others have to follow the group into the new epoch.

const ALICE = 'https://alice.example/@alice'
const BOB = 'https://bob.example/@bob'
const CAROL = 'https://carol.example/@carol'

// makeDevice returns a new device for the actor. `published` stands in for everyone's KeyPackages.
async function makeDevice(actorId: string, published: Map<string, any[]>) {
	const { publicPackage, privatePackage } = await newKeyPackage(actorId)
	const database = new FakeDatabase()
	const sent: Activity[] = []

	const codec = new CodecMls(
		{ createOrUpdateKeyPackage: async () => ({ publicKeyPackage: publicPackage, privateKeyPackage: privatePackage }) } as unknown as IController,
		database,
		{ sendActivity: async (activity: Activity) => { sent.push(activity) } } as unknown as IDelivery,
		{ getKeyPackages: async (ids: string[]) => ids.flatMap(id => published.get(id) ?? []) } as unknown as IDirectory,
		await cipherSuiteImplementation(),
		publicPackage,
		privatePackage,
		new Actor({ id: actorId }),
		'urn:uuid:' + actorId,
	)

	return {
		codec,
		publicPackage,
		group: () => [...database.groups.values()][0] as EncryptedGroup,
		// take returns the activities sent since the last call
		take: () => sent.splice(0),
	}
}

type Device = Awaited<ReturnType<typeof makeDevice>>

// deliver gives each activity to the device and returns what it decrypted
async function deliver(activities: Activity[], device: Device): Promise<(Activity | undefined)[]> {
	const result = []
	for (const activity of activities) {
		result.push(await device.codec.receiveActivity(activity))
	}
	return result
}

// note returns a message from the actor to the recipients
function note(actorId: string, to: string[], content: string): Activity {
	return new Activity({ type: 'Create', actor: actorId, to, object: { type: 'Note', id: 'urn:' + content, attributedTo: actorId, content } })
}

test.each([
	{ name: 'a third person', added: CAROL, members: [ALICE, BOB, CAROL] },
	{ name: "a member's new device", added: ALICE, members: [ALICE, BOB] },
])('a member follows a Commit that adds $name', async ({ added, members }) => {
	const published = new Map<string, any[]>()
	const alice = await makeDevice(ALICE, published)
	const bob = await makeDevice(BOB, published)
	const newcomer = await makeDevice(added, published)

	// Alice and Bob share a group
	published.set(BOB, [bob.publicPackage])
	await alice.codec.createGroup([BOB])
	await deliver(alice.take(), bob)
	expect(bob.group().members.sort()).toEqual([ALICE, BOB])
	bob.take()

	// Alice adds a device that Bob has never heard of
	published.set(added, [newcomer.publicPackage])
	await alice.codec.addGroupMembers(alice.group(), [added])
	const [welcome, commit] = alice.take()
	await deliver([commit!], bob)
	await deliver([welcome!], newcomer)
	expect([...bob.group().members].sort()).toEqual(members)
	expect(bob.group().clientState.groupContext.epoch).toBe(alice.group().clientState.groupContext.epoch)

	// Bob can read what the newcomer sends in the new epoch
	await newcomer.codec.sendActivity(newcomer.group(), note(added, [BOB], 'hello'))
	const [message] = await deliver(newcomer.take(), bob)
	expect(message?.actorId()).toBe(added)
})
