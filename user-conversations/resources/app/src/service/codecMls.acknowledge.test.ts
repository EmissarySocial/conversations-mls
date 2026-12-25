import { afterEach, expect, test, vi } from 'vitest'

import { Activity } from '../as/activity'
import { Actor } from '../as/actor'
import { type EncryptedGroup } from '../model/group'
import { CodecMls } from './codecMls'
import { cipherSuiteImplementation, newKeyPackage } from './cryptography'
import { type IController, type IDelivery, type IDirectory } from './interfaces'
import { FakeDatabase } from './testHarness'

// These tests run real MLS between two devices. Decrypting a message uses up its key, so the
// codec has to hand the message to the controller whatever happens to the Acknowledge.

const ALICE = 'https://alice.example/@alice'
const BOB = 'https://bob.example/@bob'

// makeDevice returns a new device for the actor. `published` stands in for everyone's KeyPackages.
async function makeDevice(actorId: string, published: Map<string, any[]>) {
	const { publicPackage, privatePackage } = await newKeyPackage(actorId)
	published.set(actorId, [publicPackage])
	const database = new FakeDatabase()
	const sent: Activity[] = []
	const post = vi.fn(async (activity: Activity): Promise<void> => { sent.push(activity) })

	const codec = new CodecMls(
		{ createOrUpdateKeyPackage: async () => ({ publicKeyPackage: publicPackage, privateKeyPackage: privatePackage }) } as unknown as IController,
		database,
		{ sendActivity: post } as unknown as IDelivery,
		{ getKeyPackages: async (ids: string[]) => ids.flatMap(id => published.get(id) ?? []) } as unknown as IDirectory,
		await cipherSuiteImplementation(),
		publicPackage,
		privatePackage,
		new Actor({ id: actorId }),
		'urn:uuid:' + actorId,
	)

	return {
		codec,
		post,
		group: () => [...database.groups.values()][0] as EncryptedGroup,
		// take returns the activities sent since the last call
		take: () => sent.splice(0),
	}
}

// makeConversation returns two devices that share a group
async function makeConversation() {
	const published = new Map<string, any[]>()
	const alice = await makeDevice(ALICE, published)
	const bob = await makeDevice(BOB, published)

	await alice.codec.createGroup([BOB])
	for (const activity of alice.take()) {
		await bob.codec.receiveActivity(activity)
	}
	bob.take()
	bob.post.mockClear()

	// say sends a message from Alice and returns what Bob's codec makes of it
	const say = async (content: string) => {
		await alice.codec.sendActivity(alice.group(), new Activity({
			type: 'Create',
			actor: ALICE,
			to: [BOB],
			object: { type: 'Note', id: 'urn:' + content, attributedTo: ALICE, content },
		}))
		return bob.codec.receiveActivity(alice.take()[0]!)
	}

	return { alice, bob, say }
}

afterEach(() => {
	vi.restoreAllMocks()
})

test('a message is returned when its Acknowledge fails to send', async () => {
	const { bob, say } = await makeConversation()
	const logged = vi.spyOn(console, 'error').mockImplementation(() => { })
	bob.post.mockRejectedValueOnce(new Error('offline'))

	expect((await say('one'))?.objectId()).toBe('urn:one')
	await vi.waitFor(() => expect(logged).toHaveBeenCalled())

	expect((await say('two'))?.objectId()).toBe('urn:two')
})

test('a message is returned while its Acknowledge is still being sent', async () => {
	const { bob, say } = await makeConversation()
	bob.post.mockReturnValueOnce(new Promise(() => { }))

	expect((await say('one'))?.objectId()).toBe('urn:one')
	expect(bob.post).toHaveBeenCalledTimes(1)
})

test('the sender can read the Acknowledge', async () => {
	const { alice, bob, say } = await makeConversation()

	await say('one')
	const acknowledge = await alice.codec.receiveActivity(bob.take()[0]!)
	expect(acknowledge?.type()).toBe('Acknowledge')
	expect(acknowledge?.objectId()).toBe('urn:one')
})
