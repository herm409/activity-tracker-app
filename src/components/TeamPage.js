import React, { useState, useEffect, useMemo, useCallback, Suspense } from 'react';
import { doc, getDoc, collection, query, where, onSnapshot, writeBatch, updateDoc, deleteField, deleteDoc } from 'firebase/firestore';
import { appId } from '../firebaseConfig';
import { Share2, Settings, LogOut, Trash2, Flame, Award, Medal, CheckCircle, ClipboardCopy, Users, Trophy } from 'lucide-react';
import { generateInviteCode as genCode } from '../utils/helpers';
import Leaderboard from './Leaderboard';

const CreateTeamModal = ({ onClose, onCreateTeam }) => {
    const [teamName, setTeamName] = useState('');
    const [isLoading, setIsLoading] = useState(false);

    const handleCreate = async () => {
        if (!teamName.trim()) return;
        setIsLoading(true);
        await onCreateTeam(teamName.trim());
        setIsLoading(false);
        onClose();
    };

    return (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg shadow-xl w-full max-w-sm">
                <div className="p-6 border-b"><h3 className="text-xl font-semibold">Create a New Team</h3></div>
                <div className="p-6">
                    <label htmlFor="team-name" className="block text-sm font-medium text-gray-700">Team Name</label>
                    <input type="text" id="team-name" value={teamName} onChange={(e) => setTeamName(e.target.value)} className="mt-1 block w-full p-2 border border-gray-300 rounded-md" autoFocus />
                </div>
                <div className="p-4 bg-gray-50 flex justify-end space-x-2">
                    <button onClick={onClose} className="bg-gray-200 px-4 py-2 rounded-md">Cancel</button>
                    <button onClick={handleCreate} disabled={isLoading || !teamName.trim()} className="bg-indigo-600 text-white px-4 py-2 rounded-md disabled:bg-indigo-400">
                        {isLoading ? 'Creating...' : 'Create Team'}
                    </button>
                </div>
            </div>
        </div>
    );
};

const JoinTeamModal = ({ onClose, onJoinTeam }) => {
    const [inviteCode, setInviteCode] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState('');

    const handleJoin = async () => {
        if (!inviteCode.trim()) return;
        setIsLoading(true);
        setError('');
        const success = await onJoinTeam(inviteCode.trim().toUpperCase());
        if (!success) {
            setError('Invalid invite code. Please try again.');
        } else {
            onClose();
        }
        setIsLoading(false);
    };

    return (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg shadow-xl w-full max-w-sm">
                <div className="p-6 border-b"><h3 className="text-xl font-semibold">Join an Existing Team</h3></div>
                <div className="p-6">
                    <label htmlFor="invite-code" className="block text-sm font-medium text-gray-700">6-Digit Invite Code</label>
                    <input type="text" id="invite-code" value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} className="mt-1 block w-full p-2 border border-gray-300 rounded-md" autoFocus />
                    {error && <p className="text-red-500 text-sm mt-2">{error}</p>}
                </div>
                <div className="p-4 bg-gray-50 flex justify-end space-x-2">
                    <button onClick={onClose} className="bg-gray-200 px-4 py-2 rounded-md">Cancel</button>
                    <button onClick={handleJoin} disabled={isLoading || !inviteCode.trim()} className="bg-indigo-600 text-white px-4 py-2 rounded-md disabled:bg-indigo-400">
                        {isLoading ? 'Joining...' : 'Join Team'}
                    </button>
                </div>
            </div>
        </div>
    );
};

const TeamSettingsModal = ({ teamData, onClose, onUpdateTeam, onDeleteTeam }) => {
    const [name, setName] = useState(teamData.name);
    const [handicap, setHandicap] = useState(teamData.handicap || 0);
    const [isLoading, setIsLoading] = useState(false);

    const handleSave = async () => {
        setIsLoading(true);
        await onUpdateTeam({ name, handicap: Number(handicap) });
        setIsLoading(false);
        onClose();
    };

    return (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg shadow-xl w-full max-w-sm">
                <div className="p-6 border-b"><h3 className="text-xl font-semibold">Team Settings</h3></div>
                <div className="p-6 space-y-4">
                    <div>
                        <label className="block text-sm font-medium text-gray-700">Team Name</label>
                        <input type="text" value={name} onChange={(e) => setName(e.target.value)} className="mt-1 block w-full p-2 border border-gray-300 rounded-md" />
                    </div>
                    <div>
                        <label className="block text-sm font-medium text-gray-700">Weekly Handicap (Points)</label>
                        <p className="text-xs text-gray-500 mb-1">Founding members or small teams can get a point boost.</p>
                        <input type="number" value={handicap} onChange={(e) => setHandicap(e.target.value)} className="mt-1 block w-full p-2 border border-gray-300 rounded-md" />
                    </div>
                </div>
                <div className="p-4 bg-gray-50 flex items-center justify-between">
                    <button onClick={onDeleteTeam} disabled={isLoading} className="text-red-600 hover:text-red-800 px-4 py-2 text-sm font-semibold rounded-md hover:bg-red-50">
                        Delete Team
                    </button>
                    <div className="flex space-x-2">
                        <button onClick={onClose} className="bg-gray-200 px-4 py-2 rounded-md">Cancel</button>
                        <button onClick={handleSave} disabled={isLoading} className="bg-indigo-600 text-white px-4 py-2 rounded-md disabled:bg-indigo-400">
                            {isLoading ? 'Saving...' : 'Save Changes'}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
};

const TeamDashboard = ({ teamData, teamMembers, onLeaveTeam, onShareInvite, user, onUpdateTeam, onRemoveMember, onDeleteTeam }) => {
    const [showConfirmLeave, setShowConfirmLeave] = useState(false);
    const [showSettings, setShowSettings] = useState(false);
    const [copied, setCopied] = useState(false);
    const [memberToRemove, setMemberToRemove] = useState(null);
    const [sortBy, setSortBy] = useState('score');

    const teamTotals = useMemo(() => {
        return teamMembers.reduce((acc, member) => {
            acc.exposures += member.weeklyExposures || member.exposures || 0;
            acc.presentations += member.weeklyPresentations || member.presentations || 0;
            acc.score += member.rankingScore || 0;
            acc.totalPar += (member.dailyPar || 2); // Sum of daily pars for one day
            return acc;
        }, { exposures: 0, presentations: 0, score: 0, totalPar: 0 });
    }, [teamMembers]);

    // Calculate Par To Date
    const getDaysElapsed = () => {
        const d = new Date();
        const currentDay = d.getDay(); // 0-6
        return currentDay + 1;
    };

    const daysElapsed = getDaysElapsed();
    const teamParToDate = teamTotals.totalPar * daysElapsed;
    const handicap = teamData.handicap || 0;
    const teamGrossScore = teamTotals.score + handicap;

    // Net Score: Par - Points (Golf Style. Positive = Behind/Over Par. Negative = Ahead/Under Par)
    const totalTeamScore = teamParToDate - teamGrossScore;

    const copyToClipboard = () => {
        navigator.clipboard.writeText(teamData.inviteCode);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
    };

    const isCreator = user.uid === teamData.creatorId;

    const confirmRemoveMember = async () => {
        if (memberToRemove) {
            await onRemoveMember(memberToRemove.id || memberToRemove.uid);
            setMemberToRemove(null);
        }
    };

    const sortedMembers = [...teamMembers].sort((a, b) => {
        if (sortBy === 'hustle') {
            return (b.nos || 0) - (a.nos || 0);
        }
        return (b.rankingScore || 0) - (a.rankingScore || 0);
    });

    const topScorer = [...teamMembers].sort((a,b) => (b.rankingScore || 0) - (a.rankingScore || 0))[0];
    const topHustler = [...teamMembers].sort((a,b) => (b.nos || 0) - (a.nos || 0))[0];

    // Dynamic Team Coaching String Generator (Varied & Culturally Resonant)
    const coachData = useMemo(() => {
        // Hash based on activity to ensure it changes organically as people log things, but doesn't flicker wildly on re-renders
        const seed = teamTotals.exposures + teamTotals.presentations + teamMembers.reduce((sum, m) => sum + (m.nos || 0), 0);
        const hash = seed; // Use full seed. Modulo is applied at array access.
        const getMsg = (arr) => arr[hash % arr.length];

        if (teamTotals.exposures === 0 && teamTotals.presentations === 0) {
            return { 
                text: getMsg([
                   "⚠️ Coach: Y'all moving in slow motion today! Faith without works is dead—let’s get some numbers on this board.",
                   "⚠️ Coach: Still waiting for the opening act. We can't stack wins if nobody is swinging. Let's get it active!",
                   "⚠️ Coach: The scoreboard is looking respectfully quiet right now. Who's stepping up to drop the first exposure?",
                   "⚠️ Coach: Ain't nothing gonna happen sitting on the sidelines. Let's get out there and make a wave today!",
                   "⚠️ Coach: Hello? Is the mic on? We need a spark on the board before the day runs away from us.",
                   "⚠️ Coach: The day is young, but the clock is ticking. Let's not make it a habit of starting slow. First one on the board gets the momentum!",
                   "⚠️ Coach: If you wait for the perfect moment to start, you'll be waiting all day. Pick up the phone and punch the clock!",
                   "⚠️ Coach: No activity logged yet... Remember, discipline is doing it even when you don't feel like it. Let's go!",
                   "⚠️ Coach: Big goals require big action. Let's drop that first exposure and break the seal!",
                   "⚠️ Coach: Complacency is the enemy of progress. Shake off the dust and make that first contact right now."
                ]), 
                color: "text-amber-800", bg: "bg-amber-50", border: "border-amber-200" 
            };
        }
        if (teamTotals.exposures > 0 && teamTotals.presentations < teamTotals.exposures / 4) {
            return { 
                text: getMsg([
                    "🏆 Coach: The hustle is real today—exposures are up! But we ain't playing for participation trophies. Tag your mentors in for a 3-Way Call and let's close these out!",
                    "🏆 Coach: Y'all are planting a ton of seeds, but it's time to harvest! Get a leader on a 3-Way so we can turn these conversations into conversions.",
                    "🏆 Coach: Pipeline is brewing but the presentations are light. Don't carry the weight alone—bring your mentor on the line!",
                    "🏆 Coach: Massive exposure volume! Keep the momentum pushing by locking in those 3-Way calls. Secure the bag!",
                    "🏆 Coach: We got their attention, now let's get their commitment. Stop texting and get them on a presentation!",
                    "🏆 Coach: Good volume, but low leverage. Connect your prospects with a mentor so they can see the bigger picture.",
                    "🏆 Coach: I love the activity, but the closing ratio needs love. Let a veteran step in on a 3-Way call and seal the deal.",
                    "🏆 Coach: High exposures are just the warm-up. Presentations are the main event. Let's transition these leads!",
                    "🏆 Coach: A seed unwatered won't grow. Water these exposures with a solid presentation today.",
                    "🏆 Coach: Let's turn this 'interest' into 'investment'. Bring in the heavy hitters for a 3-Way call!"
                ]), 
                color: "text-indigo-800", bg: "bg-indigo-50", border: "border-indigo-200" 
            };
        }
        if (teamTotals.presentations >= teamTotals.exposures / 4 && teamTotals.presentations > 0) {
             const nos = teamMembers.reduce((sum, m) => sum + (m.nos || 0), 0);
             if (nos < teamTotals.presentations / 2) {
                  return { 
                      text: getMsg([
                          "🔥 Coach: The pipeline is officially heavy right now! Stop playing it safe and get those decisions. Every 'No' pays the toll to a 'Yes'.",
                          "🔥 Coach: We got them to the table, now don't leave without an answer! Ain't no room for 'maybe'. Go collect those No's!",
                          "🔥 Coach: You're doing the heavy lifting, now it's time to cash out. Push for a definitive answer. Go hunt for No's!",
                          "🔥 Coach: Presentations are high—people are listening. Turn that attention into a decision. A 'No' gets you closer to the bag!",
                          "🔥 Coach: Ambiguity is the enemy. Force the issue. A clear 'No' is way better than a polite 'Let me think about it'.",
                          "🔥 Coach: We don't get paid to present, we get paid to close. If they say no, cross 'em off and keep moving. Next!",
                          "🔥 Coach: Stop being afraid of rejection. Go collect three No's today and watch a Yes fall right into your lap.",
                          "🔥 Coach: You've delivered the value, now demand the verdict. Push for decisions before the end of the day!",
                          "🔥 Coach: The follow-up is where the fortune is. Clear the pipeline—yes or no, we just need to know!",
                          "🔥 Coach: Rejection means you're actually doing the work. Go get rejected! Add a 'No' to the board!"
                      ]), 
                      color: "text-red-800", bg: "bg-red-50", border: "border-red-200" 
                  };
             }
             return { 
                 text: getMsg([
                     "🚀 Coach: Talk to 'em! The team is fully dialed in. This is what momentum looks like. Don't take your foot off the gas now!",
                     "🚀 Coach: Straight heat! Activity is up, conversions are hitting, and the hustle is unmatched. Keep duplicating this energy.",
                     "🚀 Coach: Faith, family, fitness, and FUN! Y'all are crushing the board today. Keep running the play!",
                     "🚀 Coach: The entire squad is eating today! Keep pushing, keep grinding, and let's lock in this week's W.",
                     "🚀 Coach: This is a championship-level pace right here. Love the volume and the follow-through! Elevate the standard.",
                     "🚀 Coach: Flawless execution across the board. You are putting on a masterclass for the whole organization. Keep going!",
                     "🚀 Coach: When preparation meets opportunity, the board looks exactly like this. Absolutely stellar day.",
                     "🚀 Coach: No weak links today! Every metric is hitting exactly where we need it to. Pour fuel on the fire!",
                     "🚀 Coach: The energy is contagious right now. Let's finish the day as strong as we started it. Big plays only!",
                     "🚀 Coach: This is how leaders run the system. You’ve successfully pushed through the noise. Celebrate the W and keep grinding!"
                 ]), 
                 color: "text-green-800", bg: "bg-green-50", border: "border-green-200" 
             };
        }
        return { 
            text: getMsg([
                "💡 Coach: Keep putting the reps in. The more exposures you log, the faster your team pulls ahead. Stay consistent!",
                "💡 Coach: Brick by brick. Small wins today build the dynasty tomorrow. Go get those exposures!",
                "💡 Coach: Stay locked in. The hustle you put in right now sets up your victories for the weekend.",
                "💡 Coach: We see the effort! Keep reaching out. Consistency is the only cheat code we need.",
                "💡 Coach: Don't look at the scoreboard right now, look at your daily habits. Are you hitting Par? Keep swinging.",
                "💡 Coach: Motivation gets you going, but discipline keeps you growing. Let's stay disciplined today.",
                "💡 Coach: Activity breeds more activity. Be the spark plug your team needs right now. Go hit someone up!",
                "💡 Coach: Control the controllables. You can't control their answer, but you can control your exposures. Get it done.",
                "💡 Coach: Progress > Perfection. A slightly messy exposure is better than no exposure at all. Take action!",
                "💡 Coach: Building a business takes time. You are laying the foundation today. Keep throwing up numbers!"
            ]), 
            color: "text-blue-800", bg: "bg-blue-50", border: "border-blue-200" 
        };
    }, [teamTotals, teamMembers]);

    const renderIronmanBadge = (streak) => {
        if (!streak || streak < 3) return null;
        let Icon = Medal;
        let color = "text-amber-600";
        let bg = "bg-amber-100";
        let title = `${streak} Day Ironman Streak (Bronze)`;

        if (streak >= 30) {
            Icon = Flame;
            color = "text-orange-500";
            bg = "bg-orange-100";
            title = `${streak} Day Ironman Streak (Diamond/Fire)`;
        } else if (streak >= 14) {
            Icon = Award;
            color = "text-yellow-500";
            bg = "bg-yellow-100";
            title = `${streak} Day Ironman Streak (Gold)`;
        } else if (streak >= 7) {
            color = "text-gray-400";
            bg = "bg-gray-100";
            title = `${streak} Day Ironman Streak (Silver)`;
        }

        return (
            <div className={`p-1 rounded-full ${bg} ml-2`} title={title}>
                <Icon className={`h-4 w-4 ${color}`} />
            </div>
        );
    };

    return (
        <div className="space-y-6">
            {showSettings && <TeamSettingsModal teamData={teamData} onClose={() => setShowSettings(false)} onUpdateTeam={onUpdateTeam} onDeleteTeam={onDeleteTeam} />}
            {showConfirmLeave && (
                <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
                    <div className="bg-white rounded-lg shadow-xl w-full max-w-sm">
                        <div className="p-6"><h3 className="text-xl font-semibold">Leave Team?</h3><p className="mt-2 text-gray-600">Are you sure you want to leave "{teamData.name}"?</p></div>
                        <div className="p-4 bg-gray-50 flex justify-end space-x-2">
                            <button onClick={() => setShowConfirmLeave(false)} className="bg-gray-200 px-4 py-2 rounded-md">Cancel</button>
                            <button onClick={onLeaveTeam} className="bg-red-600 text-white px-4 py-2 rounded-md">Leave</button>
                        </div>
                    </div>
                </div>
            )}
            {memberToRemove && (
                <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
                    <div className="bg-white rounded-lg shadow-xl w-full max-w-sm">
                        <div className="p-6">
                            <h3 className="text-xl font-semibold text-red-600">Remove Member?</h3>
                            <p className="mt-2 text-gray-600">Are you sure you want to remove <span className="font-bold">{memberToRemove.displayName || "this member"}</span> from the team?</p>
                        </div>
                        <div className="p-4 bg-gray-50 flex justify-end space-x-2">
                            <button onClick={() => setMemberToRemove(null)} className="bg-gray-200 px-4 py-2 rounded-md">Cancel</button>
                            <button onClick={confirmRemoveMember} className="bg-red-600 text-white px-4 py-2 rounded-md">Remove</button>
                        </div>
                    </div>
                </div>
            )}

            <div className="bg-white p-4 sm:p-6 rounded-lg shadow-sm">
                <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center">
                    <div>
                        <div className="flex items-center space-x-2">
                            <h2 className="text-2xl sm:text-3xl font-bold text-gray-900">{teamData.name}</h2>
                            {isCreator && <button onClick={() => setShowSettings(true)} className="text-gray-400 hover:text-indigo-600"><Settings className="h-5 w-5" /></button>}
                        </div>
                        <div className="mt-2 flex items-center space-x-2 bg-gray-100 p-2 rounded-lg">
                            <span className="text-sm font-medium text-gray-500">INVITE CODE:</span>
                            <span className="text-lg font-bold text-indigo-600 tracking-widest">{teamData.inviteCode}</span>
                            <button onClick={copyToClipboard} className="text-gray-500 hover:text-indigo-600 p-1">
                                {copied ? <CheckCircle className="h-5 w-5 text-green-500" /> : <ClipboardCopy className="h-5 w-5" />}
                            </button>
                        </div>
                    </div>
                    <div className="flex items-center space-x-2 mt-4 sm:mt-0">
                        <button onClick={onShareInvite} className={`flex items-center bg-indigo-600 text-white px-4 py-2 rounded-md hover:bg-indigo-700 shadow-sm text-sm transition-all ${teamMembers.length <= 1 ? 'animate-pulse ring-4 ring-indigo-300' : ''}`}><Share2 className="h-4 w-4 mr-2" /> Share Invite</button>
                        <button onClick={() => setShowConfirmLeave(true)} className="flex items-center bg-red-100 text-red-700 px-4 py-2 rounded-md hover:bg-red-200 text-sm"><LogOut className="h-4 w-4 mr-2" /> Leave</button>
                    </div>
                </div>
                <div className="mt-6 grid grid-cols-1 sm:grid-cols-3 gap-4 text-center">
                    <div className="bg-indigo-50 p-4 rounded-lg"><p className="text-sm font-medium text-indigo-700">Team Exposures</p><p className="text-4xl font-bold text-indigo-900">{teamTotals.exposures}</p></div>
                    <div className="bg-purple-50 p-4 rounded-lg"><p className="text-sm font-medium text-purple-700">Team Presentations</p><p className="text-4xl font-bold text-purple-900">{teamTotals.presentations}</p></div>
                    <div className={`p-4 rounded-lg ${totalTeamScore > 0 ? 'bg-red-50' : (totalTeamScore < 0 ? 'bg-green-50' : 'bg-gray-100')}`}>
                        <p className={`text-sm font-medium ${totalTeamScore > 0 ? 'text-red-700' : (totalTeamScore < 0 ? 'text-green-700' : 'text-gray-700')}`}>
                            Team Score {handicap !== 0 && <span className="text-xs">(HCP: {handicap})</span>}
                        </p>
                        <p className={`text-4xl font-bold ${totalTeamScore > 0 ? 'text-red-900' : (totalTeamScore < 0 ? 'text-green-900' : 'text-gray-900')}`}>
                            {totalTeamScore > 0 ? `+${totalTeamScore}` : totalTeamScore}
                        </p>
                    </div>
                </div>

                {/* Team Coach AI Feature */}
                <div className={`mt-4 w-full border rounded-lg p-3 ${coachData.bg} ${coachData.border} shadow-sm flex items-start space-x-2`}>
                    <span className={`text-sm font-semibold tracking-wide ${coachData.color} leading-snug`}>{coachData.text}</span>
                </div>
            </div>

            <div className="bg-white p-4 sm:p-6 rounded-lg shadow-sm">
                <div className="flex justify-between items-center mb-4">
                    <h3 className="text-xl font-semibold text-gray-800">Team Roster (Weekly Stats)</h3>
                    <div className="flex bg-gray-100 rounded-lg p-1">
                        <button
                            onClick={() => setSortBy('score')}
                            className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${sortBy === 'score' ? 'bg-white shadow text-indigo-700' : 'text-gray-500 hover:text-gray-700'}`}
                        >
                            Score
                        </button>
                        <button
                            onClick={() => setSortBy('hustle')}
                            className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${sortBy === 'hustle' ? 'bg-white shadow text-red-600' : 'text-gray-500 hover:text-gray-700'}`}
                        >
                            Hustle (No's)
                        </button>
                    </div>
                </div>
                <div className="space-y-3">
                    {sortedMembers.map((member, index) => (
                        <div key={member.uid || member.userId || member.id} className={`p-3 rounded-lg flex items-center justify-between ${member.uid === user.uid || member.userId === user.uid ? 'bg-indigo-100 border-2 border-indigo-500' : 'bg-gray-50'}`}>
                            <div className="flex items-center">
                                <span className="font-bold text-lg w-8">{index + 1}</span>
                                <span className="font-medium flex flex-col">
                                    <div className="flex flex-wrap items-center mt-0.5">
                                        {member.displayName || "Unknown User"}
                                        {renderIronmanBadge(member.ironmanStreak)}
                                        {topScorer && topScorer.uid === member.uid && (member.rankingScore > 0) && (
                                            <span className="ml-1.5 text-[10px] bg-yellow-100 text-yellow-800 font-bold px-1.5 py-0.5 rounded-full border border-yellow-300 shadow-sm whitespace-nowrap">👑 MVP</span>
                                        )}
                                        {topHustler && topHustler.uid === member.uid && (member.nos > 0) && (
                                            <span className="ml-1.5 text-[10px] bg-red-100 text-red-800 font-bold px-1.5 py-0.5 rounded-full border border-red-300 shadow-sm whitespace-nowrap">🔥 Top Hustler</span>
                                        )}
                                    </div>
                                    <span className="text-xs text-gray-500 font-normal mt-0.5 flex items-center">
                                        Exposures: {member.weeklyExposures || member.exposures || 0}
                                        {(member.weeklyExposures || member.exposures || 0) === 0 && (
                                            <span className="ml-2 italic text-gray-400 bg-gray-200 px-1.5 py-0.5 rounded text-[10px]">Pending Activity...</span>
                                        )}
                                    </span>
                                </span>
                            </div>
                            <div className="flex items-center space-x-3">
                                {sortBy === 'score' ? (
                                    <span className="font-bold text-lg text-indigo-600">{member.rankingScore || 0} pts</span>
                                ) : (
                                    <span className="font-bold text-lg text-red-600">{member.nos || 0} No's</span>
                                )}
                                {isCreator && (member.uid !== user.uid && member.userId !== user.uid && member.id !== user.uid) && (
                                    <button onClick={() => setMemberToRemove(member)} className="text-gray-400 hover:text-red-600 p-1" title="Remove Member">
                                        <Trash2 className="h-5 w-5" />
                                    </button>
                                )}
                            </div>
                        </div>
                    ))}
                    {teamMembers.length === 0 && <p className="text-center text-gray-500 py-4">No team members found.</p>}
                </div>
            </div>
        </div>
    );
};

const TeamPage = ({ user, db, userProfile, setUserProfile, weekId }) => {
    const [showCreateModal, setShowCreateModal] = useState(false);
    const [showJoinModal, setShowJoinModal] = useState(false);
    const [teamData, setTeamData] = useState(null);
    const [stats, setStats] = useState({});
    const [isLoading, setIsLoading] = useState(true);

    const handleCreateTeam = async (teamName) => {
        if (!user || !db || !userProfile.displayName) return;
        setIsLoading(true);
        try {
            let newCode = '';
            let codeExists = true;

            while (codeExists) {
                newCode = genCode();
                const codeRef = doc(db, 'artifacts', appId, 'public', 'data', 'inviteCodes', newCode);
                const codeSnap = await getDoc(codeRef);
                codeExists = codeSnap.exists();
            }

            const teamColRef = collection(db, 'artifacts', appId, 'public', 'data', 'teams');
            const newTeamRef = doc(teamColRef);

            const batch = writeBatch(db);
            const teamPayload = {
                name: teamName,
                inviteCode: newCode,
                creatorId: user.uid,
                createdAt: new Date(),
                roster: {
                    [user.uid]: { displayName: userProfile.displayName, joinedAt: new Date() }
                }
            };

            batch.set(newTeamRef, teamPayload);
            const codeRef = doc(db, 'artifacts', appId, 'public', 'data', 'inviteCodes', newCode);
            batch.set(codeRef, { teamId: newTeamRef.id });
            const userProfileRef = doc(db, 'artifacts', appId, 'users', user.uid);
            batch.update(userProfileRef, { teamId: newTeamRef.id });

            // Initialize stats
            const statsRef = doc(db, 'artifacts', appId, 'leaderboard', weekId, 'entries', user.uid);
            batch.set(statsRef, {
                displayName: userProfile.displayName,
                teamId: newTeamRef.id,
                exposures: 0,
                presentations: 0,
                weeklyExposures: 0,
                weeklyPresentations: 0,
                userId: user.uid,
                weekId: weekId,
                lastUpdated: new Date()
            }, { merge: true });

            await batch.commit();
            setUserProfile(prev => ({ ...prev, teamId: newTeamRef.id }));
        } catch (error) {
            console.error("Error creating team:", error);
        } finally {
            setIsLoading(false);
        }
    };

    const handleJoinTeam = async (inviteCode) => {
        if (!user || !db || !userProfile.displayName) return false;
        const codeRef = doc(db, 'artifacts', appId, 'public', 'data', 'inviteCodes', inviteCode);
        const codeSnap = await getDoc(codeRef);
        if (codeSnap.exists()) {
            const { teamId } = codeSnap.data();

            const batch = writeBatch(db);
            const userProfileRef = doc(db, 'artifacts', appId, 'users', user.uid);
            batch.update(userProfileRef, { teamId });

            const teamRef = doc(db, 'artifacts', appId, 'public', 'data', 'teams', teamId);
            batch.update(teamRef, {
                [`roster.${user.uid}`]: { displayName: userProfile.displayName, joinedAt: new Date() }
            });

            const statsRef = doc(db, 'artifacts', appId, 'leaderboard', weekId, 'entries', user.uid);
            batch.set(statsRef, {
                displayName: userProfile.displayName,
                teamId: teamId,
                exposures: 0,
                presentations: 0,
                weeklyExposures: 0,
                weeklyPresentations: 0,
                userId: user.uid,
                weekId: weekId,
                lastUpdated: new Date()
            }, { merge: true });

            await batch.commit();
            setUserProfile(prev => ({ ...prev, teamId }));
            return true;
        }
        return false;
    };

    const handleLeaveTeam = useCallback(async () => {
        if (!user || !db) return;
        const CurrentTeamId = userProfile.teamId; // Capture current ID

        const userProfileRef = doc(db, 'artifacts', appId, 'users', user.uid);
        await updateDoc(userProfileRef, { teamId: null });

        if (CurrentTeamId) {
            try {
                const teamRef = doc(db, 'artifacts', appId, 'public', 'data', 'teams', CurrentTeamId);
                // Remove self from roster
                await updateDoc(teamRef, { [`roster.${user.uid}`]: deleteField() });
            } catch (e) {
                console.error("Error removing from roster", e);
            }
        }

        if (weekId) {
            const statsRef = doc(db, 'artifacts', appId, 'leaderboard', weekId, 'entries', user.uid);
            try {
                await updateDoc(statsRef, { teamId: null });
            } catch (e) { }
        }

        setUserProfile(prev => ({ ...prev, teamId: null }));
        setTeamData(null);
        setStats({});
    }, [user, db, setUserProfile, weekId, userProfile.teamId]);

    const handleShareInvite = () => {
        if (teamData) {
            const shareText = `Join my accountability team "${teamData.name}" on the Activity Tracker! Use this code: ${teamData.inviteCode}`;
            navigator.share({ title: 'Join My Team!', text: shareText });
        }
    };

    // 1. Fetch Team Data
    useEffect(() => {
        let unsubscribe = () => { };

        const fetchTeamData = async () => {
            if (!db || !userProfile.teamId) {
                setIsLoading(false);
                setTeamData(null);
                return;
            }
            setIsLoading(true);

            const teamRef = doc(db, 'artifacts', appId, 'public', 'data', 'teams', userProfile.teamId);
            unsubscribe = onSnapshot(teamRef, async (docSnap) => {
                if (!docSnap.exists()) {
                    handleLeaveTeam();
                    return;
                }
                const data = docSnap.data();
                setTeamData({ id: docSnap.id, ...data });
                setIsLoading(false);

                // Auto-Eviction Logic
                try {
                    const myId = userProfile.uid;
                    if (data.roster && !data.roster[myId]) {
                        console.log("I am missing from the team roster. Auto-leaving...");
                        handleLeaveTeam();
                    } else if (!data.roster) {
                        if (data.creatorId === myId) {
                            console.log("Creating missing roster...");
                            await updateDoc(teamRef, {
                                roster: { [myId]: { displayName: userProfile.displayName, joinedAt: new Date() } }
                            });
                        } else {
                            handleLeaveTeam();
                        }
                    }
                } catch (err) {
                    console.error("Auto-eviction failed:", err);
                }
            }, (error) => {
                console.error("Error fetching Team Data:", error);
                setIsLoading(false);
                // If it's a permission error, maybe we should just clear data?
                // setTeamData(null); 
            });
        };

        if (db && userProfile.uid && userProfile.teamId) {
            fetchTeamData();
        } else if (!userProfile.teamId) {
            setIsLoading(false);
        }

        return () => unsubscribe();
    }, [db, userProfile.uid, userProfile.teamId, userProfile.displayName, handleLeaveTeam]);

    // 2. Fetch Weekly Stats
    useEffect(() => {
        if (!db || !weekId || !userProfile.teamId) {
            setStats({});
            return;
        }

        const statsCollectionRef = collection(db, 'artifacts', appId, 'leaderboard', weekId, 'entries');
        const qStats = query(statsCollectionRef, where("teamId", "==", userProfile.teamId));

        const unsubscribeStats = onSnapshot(qStats, (snapshot) => {
            const statMap = {};
            snapshot.docs.forEach(d => {
                const data = d.data();
                const uid = data.userId || d.id;
                statMap[uid] = data;
            });
            setStats(statMap);
        }, (error) => {
            console.error("Error fetching team stats:", error);
        });

        return () => unsubscribeStats();
    }, [db, weekId, userProfile.teamId]);

    // 3. Merge Roster and Stats
    const teamMembers = useMemo(() => {
        const roster = teamData?.roster || {};

        const rosterIds = Object.keys(roster);

        return rosterIds.map(uid => {
            const rosterUser = roster[uid] || {};
            const userStats = stats[uid] || {};

            const displayName = rosterUser.displayName || userStats.displayName || "Unknown Member";

            return {
                ...rosterUser,
                ...userStats,
                displayName,
                uid,
                userId: uid,
                id: uid,
                weeklyExposures: userStats.weeklyExposures || userStats.exposures || 0,
                exposures: userStats.weeklyExposures || userStats.exposures || 0,
                weeklyPresentations: userStats.weeklyPresentations || userStats.presentations || 0,
                presentations: userStats.weeklyPresentations || userStats.presentations || 0,
                nos: userStats.nos || 0,
                ironmanStreak: userStats.ironmanStreak || 0,
                rankingScore: userStats.rankingScore || 0,
                dailyPar: userStats.dailyPar || 2
            };
        });
    }, [teamData, stats]);


    const handleUpdateTeam = async (updates) => {
        if (!user || !db || !teamData) return;
        const teamRef = doc(db, 'artifacts', appId, 'public', 'data', 'teams', teamData.id);
        await updateDoc(teamRef, updates);
        setTeamData(prev => ({ ...prev, ...updates }));
    };

    const handleRemoveMember = async (memberId) => {
        if (!user || !db || !teamData) return;
        if (user.uid !== teamData.creatorId) return;

        try {
            // Remove from Team Roster on Team Doc
            const teamRef = doc(db, 'artifacts', appId, 'public', 'data', 'teams', teamData.id);
            await updateDoc(teamRef, {
                [`roster.${memberId}`]: deleteField()
            });
            // The removed user will automatically clean up their own profile on their next login or snapshot update due to the Auto-Eviction logic.
        } catch (error) {
            console.error("Error removing member:", error);
        }
    };

    const handleDeleteTeam = async () => {
        if (!user || !db || !teamData) return;
        if (!window.confirm("Are you sure you want to permanently delete this team? This action cannot be undone.")) return;
        
        setIsLoading(true);
        try {
            const teamRef = doc(db, 'artifacts', appId, 'public', 'data', 'teams', teamData.id);
            const batch = writeBatch(db);
            batch.delete(teamRef);
            if (teamData.inviteCode) {
                const codeRef = doc(db, 'artifacts', appId, 'public', 'data', 'inviteCodes', teamData.inviteCode);
                batch.delete(codeRef);
            }
            await batch.commit();
        } catch (error) {
            console.error("Error deleting team:", error);
            setIsLoading(false);
        }
    };

    if (isLoading) {
        return <div className="text-center p-10">Loading Team...</div>;
    }

    if (!userProfile.teamId) {
        return (
            <div className="text-center bg-white p-8 rounded-lg shadow-sm">
                {showCreateModal && <CreateTeamModal onClose={() => setShowCreateModal(false)} onCreateTeam={handleCreateTeam} />}
                {showJoinModal && <JoinTeamModal onClose={() => setShowJoinModal(false)} onJoinTeam={handleJoinTeam} />}
                <Users className="mx-auto h-12 w-12 text-indigo-400" />
                <h2 className="mt-4 text-2xl font-bold text-gray-900">Team Accountability</h2>
                <p className="mt-2 text-gray-600">Create a team to track progress with your peers, or join an existing one.</p>
                <div className="mt-6 flex justify-center space-x-4">
                    <button onClick={() => setShowCreateModal(true)} className="bg-indigo-600 text-white px-6 py-3 rounded-md font-semibold">Create a Team</button>
                    <button onClick={() => setShowJoinModal(true)} className="bg-white text-indigo-700 px-6 py-3 rounded-md font-semibold border border-indigo-200 hover:bg-indigo-50">Join a Team</button>
                </div>
            </div>
        );
    }

    if (!teamData) {
        return <div className="text-center p-10 text-gray-500">Loading Team Data...</div>;
    }

    return <TeamDashboard teamData={teamData} teamMembers={teamMembers} onLeaveTeam={handleLeaveTeam} onShareInvite={handleShareInvite} user={user} onUpdateTeam={handleUpdateTeam} onRemoveMember={handleRemoveMember} onDeleteTeam={handleDeleteTeam} />;
};

// ── Team Page Shell with Sub-Navigation ────────────────────────────────────
const TeamPageWithNav = ({ user, db, userProfile, setUserProfile, weekId }) => {
    const [subTab, setSubTab] = useState('myteam');

    const subTabs = [
        { id: 'myteam',      label: 'My Team',    icon: Users },
        { id: 'leaderboard', label: 'Leaderboard', icon: Trophy },
    ];

    return (
        <div className="space-y-4">
            {/* Sub-navigation */}
            <div className="flex bg-gray-100 p-1 rounded-xl gap-1">
                {subTabs.map(tab => {
                    const Icon = tab.icon;
                    const isActive = subTab === tab.id;
                    return (
                        <button
                            key={tab.id}
                            onClick={() => setSubTab(tab.id)}
                            className={`flex-1 flex items-center justify-center gap-2 py-2 px-3 rounded-lg text-sm font-semibold transition-all ${
                                isActive
                                    ? 'bg-white text-indigo-700 shadow-sm'
                                    : 'text-gray-500 hover:text-gray-700'
                            }`}
                        >
                            <Icon className="h-4 w-4" />
                            {tab.label}
                        </button>
                    );
                })}
            </div>

            {/* Sub-tab content */}
            {subTab === 'myteam' && (
                <TeamPage
                    user={user}
                    db={db}
                    userProfile={userProfile}
                    setUserProfile={setUserProfile}
                    weekId={weekId}
                />
            )}
            {subTab === 'leaderboard' && (
                <Suspense fallback={<div className="text-center p-10 text-gray-400">Loading Leaderboard...</div>}>
                    <Leaderboard db={db} weekId={weekId} user={user} />
                </Suspense>
            )}
        </div>
    );
};

export default TeamPageWithNav;
